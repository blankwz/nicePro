import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import {
  NiceProError,
  redactString,
  type AuthVerifier,
} from "@nicepro/core";
import {
  DefaultSecretResolver,
  validateConfigDocument,
  type SecretResolver,
} from "@nicepro/config";
import {
  createSqlProviderFromProfile,
  diagnoseProfileWithFactory,
} from "@nicepro/provider-factory";
import {
  KernelHost,
  createKernelHttpApp,
  startNodeHttpServer,
  type RunningHttpServer,
} from "@nicepro/runtime-node";
import {
  FileBackedConsoleService,
  createConsoleApp,
  type BackupStatusSnapshot,
} from "@nicepro/console";
import { FilesystemFileStorage } from "@nicepro/storage-filesystem";
import { verifyStoredApiToken } from "@nicepro/app-hamsternest";
import { APP_REGISTRY, runBackup, type AppManifestEntry } from "./index.js";

export interface DeployConfig {
  readonly kind?: "DeploymentConfig";
  readonly app: string;
  readonly mode?: "production" | "development";
  readonly stateFile: string;
  readonly listen: {
    readonly host: string;
    readonly port: number;
  };
  readonly files?: {
    readonly kind: "filesystem" | "none";
    readonly rootDir?: string;
  };
  readonly adminTokenRef?: string;
  readonly backup?: {
    readonly cron?: string;
    readonly intervalMs?: number;
    readonly outDir: string;
    readonly keep?: number;
  };
}

const APP_ALIASES: Readonly<Record<string, string>> = {
  prompts: "prompts-vault",
  inventory: "inventory-demo",
  hamsternest: "hamsternest",
};

function resolveAppFromName(name: string): AppManifestEntry {
  const canonical = APP_ALIASES[name] ?? name;
  const entry = APP_REGISTRY[canonical];
  if (!entry) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Unknown app "${name}" in deploy config (supported: ${Object.keys(APP_REGISTRY).join(", ")})`,
    });
  }
  return entry;
}

function matchCronField(field: string, value: number): boolean {
  if (field === "*") return true;
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("*/")) {
      const step = Number(trimmed.slice(2));
      if (Number.isInteger(step) && step > 0 && value % step === 0) return true;
    } else if (trimmed.includes("-")) {
      const [lo, hi] = trimmed.split("-").map(Number);
      if (lo !== undefined && hi !== undefined && value >= lo && value <= hi) return true;
    } else if (Number(trimmed) === value) {
      return true;
    }
  }
  return false;
}

export function matchesCronExpression(cron: string, date: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string];
  return (
    matchCronField(min, date.getMinutes()) &&
    matchCronField(hour, date.getHours()) &&
    matchCronField(dom, date.getDate()) &&
    matchCronField(mon, date.getMonth() + 1) &&
    matchCronField(dow, date.getDay())
  );
}

export interface RunningNiceProServer {
  readonly url: string;
  readonly port: number;
  readonly mode: "production" | "development";
  readonly appId: string;
  readonly host: KernelHost;
  readonly consoleService: FileBackedConsoleService;
  readonly triggerBackupNow: () => Promise<BackupStatusSnapshot | null>;
  readonly getLastBackup: () => BackupStatusSnapshot | null;
  readonly close: () => Promise<void>;
}

export interface StartNiceProServerOptions {
  readonly config: DeployConfig;
  readonly secretResolver?: SecretResolver;
  readonly logWriter?: (line: string) => void;
}

export function loadDeployConfigFile(configPath: string): DeployConfig {
  if (!fs.existsSync(configPath)) {
    throw new NiceProError({
      code: "NOT_FOUND",
      message: `Deploy config file not found: ${configPath}`,
    });
  }
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
  const validation = validateConfigDocument(raw, { mode: "runtime" });
  if (!validation.valid) {
    const details = validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Invalid deploy config (${configPath}): ${details}`,
    });
  }
  return raw as DeployConfig;
}

export async function startNiceProServer(
  options: StartNiceProServerOptions,
): Promise<RunningNiceProServer> {
  const { config } = options;
  const validation = validateConfigDocument(config, { mode: "runtime" });
  if (!validation.valid) {
    const details = validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Invalid deploy config: ${details}`,
    });
  }

  const mode: "production" | "development" = config.mode ?? "production";
  const secretResolver = options.secretResolver ?? new DefaultSecretResolver({ env: process.env });
  const writeLog = options.logWriter ?? ((line: string) => process.stdout.write(`${line}\n`));

  const logJson = (record: Record<string, unknown>) => {
    writeLog(JSON.stringify({ ts: new Date().toISOString(), ...record }));
  };

  // Enforce strict production admin token requirement
  let adminToken: string;
  let ephemeralDevToken = false;
  if (config.adminTokenRef) {
    adminToken = secretResolver.resolve(config.adminTokenRef);
  } else if (mode === "development") {
    adminToken = `np_dev_${crypto.randomBytes(12).toString("hex")}`;
    ephemeralDevToken = true;
  } else {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message:
        "Production mode requires adminTokenRef (e.g. env:NICEPRO_ADMIN_TOKEN); refusing to start without a configured admin token",
    });
  }

  const appManifest = resolveAppFromName(config.app);
  const stateFile = path.resolve(config.stateFile);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const fileStorage =
    config.files?.kind === "filesystem" && config.files.rootDir
      ? new FilesystemFileStorage({ rootDir: path.resolve(config.files.rootDir) })
      : undefined;

  const kernelHost = new KernelHost({
    appId: appManifest.appId,
    secretResolver,
    createKernel: ({ sqlProvider, profileId, profileRevision }) =>
      appManifest.createKernel({
        sqlProvider,
        profileId,
        profileRevision,
        ...(fileStorage ? { fileStorage } : {}),
      }),
  });

  let lastBackup: BackupStatusSnapshot | null = null;
  let backupsTotal = 0;
  let backupErrorsTotal = 0;

  const consoleService = new FileBackedConsoleService(
    stateFile,
    (profile) => diagnoseProfileWithFactory(profile, secretResolver, { timeoutMs: 10_000 }),
    {
      diagnoseTimeoutMs: 10_000,
      activateFn: async (profile, confirmDatasetId, nextRevision) => {
        const res = await kernelHost.activate(profile, confirmDatasetId, nextRevision);
        return { description: res.description };
      },
      initSchemaFn: async (profile) => {
        if (profile.appId !== appManifest.appId) {
          throw new NiceProError({
            code: "CONFLICT",
            message: `Profile appId "${profile.appId}" does not match server appId "${appManifest.appId}"`,
          });
        }
        const provider = await createSqlProviderFromProfile(profile, secretResolver);
        try {
          const desc = await provider.describe();
          const dialect = desc.provider === "postgres" ? "postgres" : "sqlite-family";
          await appManifest.initializeSchema(provider, dialect);
          return { dialect };
        } finally {
          await provider.close().catch(() => undefined);
        }
      },
      onMaintenanceChange: (enabled) => kernelHost.setMaintenanceMode(enabled),
      getRuntimeStatus: () => kernelHost.getStatus(),
      getBackupStatus: () => lastBackup,
    },
  );

  // If state file already has an active profile, activate it on startup; otherwise enter bootstrap mode
  const initialState = await consoleService.getActiveState();
  const savedProfiles = await consoleService.listProfiles();
  if (initialState.activeProfileId) {
    const activeProf = savedProfiles.find((p) => p.id === initialState.activeProfileId);
    if (activeProf) {
      await kernelHost.activate(activeProf, activeProf.datasetId, initialState.profileRevision);
    }
  }

  const authVerifier: AuthVerifier = {
    async verify(req) {
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!token) return null;
      if (token === adminToken) {
        return {
          id: "nicepro-admin",
          scopes: ["read", "write", "feed", "admin", "nicepro.admin", "inventory.read", "inventory.write"],
        };
      }
      if (appManifest.appId === "hamsternest") {
        const slot = kernelHost.current();
        if (slot) {
          return verifyStoredApiToken(slot.provider, slot.dialect, token);
        }
      }
      return null;
    },
  };

  let httpRequestsTotal = 0;
  let httpErrorsTotal = 0;

  const rootApp = new Hono();

  // Structured JSON access logging middleware (zero sensitive fields)
  rootApp.use("*", async (c, next) => {
    const start = Date.now();
    const requestId = c.req.header("x-request-id") ?? crypto.randomUUID();
    await next();
    const durationMs = Date.now() - start;
    const status = c.res.status;
    httpRequestsTotal++;
    if (status >= 500) httpErrorsTotal++;
    const st = kernelHost.getStatus();
    logJson({
      level: status >= 500 ? "error" : "info",
      event: "http_request",
      requestId,
      method: c.req.method,
      route: c.req.path,
      status,
      durationMs,
      profileId: st.profileId,
    });
  });

  // Liveness probe
  rootApp.get("/health", (c) => {
    const st = kernelHost.getStatus();
    return c.json({
      ok: true,
      status: "alive",
      mode,
      appId: appManifest.appId,
      activeProfileId: st.profileId,
      bootstrapMode: !st.active,
    });
  });

  // Readiness probe: verifies active provider via real describe()
  rootApp.get("/ready", async (c) => {
    const slot = kernelHost.current();
    if (!slot) {
      return c.json(
        {
          ok: false,
          ready: false,
          reason: "Bootstrap mode: no active data source profile configured yet",
        },
        503,
      );
    }
    try {
      const desc = await Promise.race([
        slot.provider.describe(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Readiness describe() timeout")), 5_000),
        ),
      ]);
      return c.json({
        ok: true,
        ready: true,
        profileId: slot.profile.id,
        provider: desc.provider,
        transport: desc.transport,
        datasetId: desc.datasetId,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          ready: false,
          profileId: slot.profile.id,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
        503,
      );
    }
  });

  // Prometheus text metrics (requires nicepro.admin scope)
  rootApp.get("/metrics", async (c) => {
    const principal = await authVerifier.verify(c.req.raw);
    if (!principal || !principal.scopes.includes("nicepro.admin")) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Admin scope required" } }, 401);
    }
    const st = kernelHost.getStatus();
    const lines = [
      "# HELP nicepro_http_requests_total Total HTTP requests handled",
      "# TYPE nicepro_http_requests_total counter",
      `nicepro_http_requests_total ${httpRequestsTotal}`,
      "# HELP nicepro_http_errors_total Total HTTP 5xx responses",
      "# TYPE nicepro_http_errors_total counter",
      `nicepro_http_errors_total ${httpErrorsTotal}`,
      "# HELP nicepro_active_backend_up Whether an active data source backend is attached (1=yes, 0=bootstrap)",
      "# TYPE nicepro_active_backend_up gauge",
      `nicepro_active_backend_up ${st.active ? 1 : 0}`,
      "# HELP nicepro_backups_total Total scheduled backups executed",
      "# TYPE nicepro_backups_total counter",
      `nicepro_backups_total ${backupsTotal}`,
      "# HELP nicepro_backup_errors_total Total scheduled backup failures",
      "# TYPE nicepro_backup_errors_total counter",
      `nicepro_backup_errors_total ${backupErrorsTotal}`,
    ];
    return new Response(`${lines.join("\n")}\n`, {
      status: 200,
      headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
    });
  });

  rootApp.route(
    "/",
    createConsoleApp({ service: consoleService, authVerifier, defaultAppId: appManifest.appId }),
  );
  rootApp.route(
    "/",
    createKernelHttpApp({ host: kernelHost, routes: appManifest.routes, authVerifier }),
  );

  let server: RunningHttpServer;
  try {
    server = await startNodeHttpServer(rootApp, config.listen.port, config.listen.host);
  } catch (err) {
    await kernelHost.close().catch(() => undefined);
    if (err && typeof err === "object" && (err as { code?: string }).code === "EADDRINUSE") {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Port ${config.listen.host}:${config.listen.port} is already in use. Change listen.port in deploy config and retry.`,
      });
    }
    throw err;
  }

  // Scheduled in-process backup reusing P11 runBackup
  let backupRunning = false;
  let lastCronMinuteKey = "";
  const triggerBackupNow = async (): Promise<BackupStatusSnapshot | null> => {
    if (!config.backup || backupRunning) return lastBackup;
    const st = kernelHost.getStatus();
    if (!st.profileId) return lastBackup;
    backupRunning = true;
    try {
      const res = await runBackup({
        stateFile,
        profileId: st.profileId,
        outDir: path.resolve(config.backup.outDir),
        ...(config.backup.keep !== undefined ? { keep: config.backup.keep } : {}),
        ...(config.files?.kind === "filesystem" && config.files.rootDir
          ? { filesDir: path.resolve(config.files.rootDir) }
          : {}),
        secretResolver,
      });
      backupsTotal++;
      lastBackup = {
        timestamp: new Date().toISOString(),
        ok: true,
        profileId: res.profileId,
        backupDir: res.backupDir,
        retainedCount: res.retainedCount,
      };
      logJson({
        level: "info",
        event: "scheduled_backup",
        ok: true,
        profileId: res.profileId,
        retainedCount: res.retainedCount,
      });
      return lastBackup;
    } catch (err) {
      backupsTotal++;
      backupErrorsTotal++;
      const msg = redactString(err instanceof Error ? err.message : String(err));
      lastBackup = {
        timestamp: new Date().toISOString(),
        ok: false,
        profileId: st.profileId,
        error: msg,
      };
      logJson({
        level: "error",
        event: "scheduled_backup",
        ok: false,
        profileId: st.profileId,
        error: msg,
      });
      return lastBackup;
    } finally {
      backupRunning = false;
    }
  };

  let backupTimer: ReturnType<typeof setInterval> | undefined;
  if (config.backup) {
    if (config.backup.intervalMs !== undefined) {
      backupTimer = setInterval(() => {
        void triggerBackupNow();
      }, config.backup.intervalMs);
      backupTimer.unref();
    } else if (config.backup.cron) {
      const cronExpr = config.backup.cron;
      backupTimer = setInterval(() => {
        const now = new Date();
        const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
        if (minuteKey !== lastCronMinuteKey && matchesCronExpression(cronExpr, now)) {
          lastCronMinuteKey = minuteKey;
          void triggerBackupNow();
        }
      }, 30_000);
      backupTimer.unref();
    }
  }

  logJson({
    level: "info",
    event: "server_started",
    appId: appManifest.appId,
    mode,
    url: server.url,
    bootstrapMode: kernelHost.current() === null,
    activeProfileId: kernelHost.getStatus().profileId,
  });

  if (mode === "development" && ephemeralDevToken) {
    // Only in development mode with ephemeral token print one-click console URL
    process.stderr.write(`One-click dev console: ${server.url}/console?token=${adminToken}\n`);
  }

  return {
    url: server.url,
    port: server.port,
    mode,
    appId: appManifest.appId,
    host: kernelHost,
    consoleService,
    triggerBackupNow,
    getLastBackup: () => lastBackup,
    close: async () => {
      if (backupTimer) clearInterval(backupTimer);
      await server.close();
      await kernelHost.close();
    },
  };
}
