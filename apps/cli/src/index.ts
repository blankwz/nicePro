#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultSecretResolver, validateYamlFile, type SecretResolver } from "@nicepro/config";
import {
  redactString,
  redactValue,
  type ExecutionContext,
  type FileStorage,
  type SqlProvider,
} from "@nicepro/core";
import {
  exportMigrationBundle,
  importMigrationBundle,
  planMigration,
  verifyMigrationBundle,
  type MigrationManifest,
} from "@nicepro/migration";
import {
  assertSafeConnectionParams,
  assertValidSecretRefs,
  createSqlProviderFromProfile,
  diagnoseProfileWithFactory,
  type ConnectionParamValue,
  type ProfileConnectionSpec,
} from "@nicepro/provider-factory";
import type { ApplicationKernel, EntityDefinition, RouteSpec, SqlDialectFamily } from "@nicepro/query";
import { FilesystemFileStorage } from "@nicepro/storage-filesystem";
import { appManifest as hamsternestManifest } from "@nicepro/app-hamsternest";
import { appManifest as inventoryManifest } from "@nicepro/app-inventory";
import { appManifest as promptsManifest } from "@nicepro/app-prompts";
import { loadDeployConfigFile, startNiceProServer } from "./serve.js";
import { generateTypedClientSource, scaffoldAppPack } from "./init.js";
import { startCockpitServer } from "@nicepro/cockpit";

export * from "./serve.js";
export * from "./init.js";

export interface CliResult {
  readonly exitCode: number;
  readonly output: Record<string, unknown>;
}

export interface AppManifestEntry {
  readonly appId: string;
  readonly schemaVersion: number;
  readonly entities: Readonly<Record<string, EntityDefinition>>;
  readonly entityOrder: readonly string[];
  readonly routes: readonly RouteSpec[];
  readonly initializeSchema: (provider: SqlProvider, dialect: SqlDialectFamily) => Promise<void>;
  readonly createKernel: (options: {
    readonly sqlProvider: SqlProvider;
    readonly profileId: string;
    readonly profileRevision: string;
    readonly fileStorage?: FileStorage;
  }) => ApplicationKernel;
}

export const APP_REGISTRY: Readonly<Record<string, AppManifestEntry>> = {
  [hamsternestManifest.appId]: hamsternestManifest,
  [inventoryManifest.appId]: inventoryManifest,
  [promptsManifest.appId]: promptsManifest,
};

interface PersistedProfileEntry {
  readonly id: string;
  readonly appId: string;
  readonly kind: "sql" | "http";
  readonly provider: "sqlite" | "postgres" | "libsql" | "d1" | "http";
  readonly transport?: string;
  readonly datasetId: string;
  readonly connection?: Readonly<Record<string, ConnectionParamValue>>;
  readonly secretRef?: string;
  readonly secretRefs?: Readonly<Record<string, string>>;
  readonly secretConfigured: boolean;
  readonly verified: boolean;
  readonly description?: unknown;
}

interface PersistedStateFile {
  readonly schemaVersion: 1;
  readonly activeProfileId: string | null;
  readonly revisionCounter: number;
  readonly maintenanceMode: boolean;
  readonly profiles: readonly PersistedProfileEntry[];
  readonly lastMigrationVerification?: unknown;
  readonly auditLog?: readonly unknown[];
}

export interface CliAsyncDeps {
  readonly sourceProvider?: SqlProvider;
  readonly targetProvider?: SqlProvider;
  readonly targetDialect?: SqlDialectFamily;
  readonly entities?: Readonly<Record<string, EntityDefinition>>;
  readonly entityOrder?: readonly string[];
  readonly fileStorage?: FileStorage;
  readonly targetFileStorage?: FileStorage;
  readonly secretResolver?: SecretResolver;
  readonly ctx?: ExecutionContext;
}

const VALID_PROVIDERS = new Set(["sqlite", "postgres", "libsql", "d1", "http"]);

const CLI_HELP = {
  command: "help",
  usage: "nicepro <command> [options]",
  exitCodes: { 0: "success", 1: "execution error", 2: "argument or usage error" },
  commands: [
    "nicepro config validate <file> [--draft]",
    "nicepro doctor --state <file> [--profile <id>]",
    "nicepro profile list --state <file>",
    "nicepro profile save <id> --state <file> --app <appId> --provider <sqlite|postgres|libsql|d1|http> --dataset <datasetId> [--kind sql|http] [--transport <t>] [--connection k=v ...] [--secret-ref k=env:VAR ...]",
    "nicepro profile diagnose <id> --state <file>",
    "nicepro profile activate <id> --state <file> --confirm-dataset <datasetId>",
    "nicepro db init --state <file> --profile <id>",
    "nicepro migrate export --state <file> --profile <id> --bundle <dir> [--files-dir <dir>]",
    "nicepro migrate verify <bundleDir> [--app <appId>] [--schema <ver>]",
    "nicepro migrate plan --state <file> --profile <targetId> --bundle <dir> --confirm-dataset <id>",
    "nicepro migrate import --state <file> --profile <targetId> --bundle <dir> [--checkpoint <file>] [--resume] [--init-schema] [--files-dir <dir>]",
    "nicepro backup --state <file> --profile <id> --out <dir> [--keep <n>] [--files-dir <dir>]",
    "nicepro serve --config <deploy.json> [--dev]",
    "nicepro cockpit [--port 8788] [--open]",
    "nicepro init <appId> [--dir applications/<appId>]",
    "nicepro gen client --app <appId> --out <file.ts>",
  ],
};

function getFlagValue(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function getAllFlagValues(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name && i + 1 < argv.length) {
      out.push(argv[i + 1]!);
      i++;
    }
  }
  return out;
}

function hasFlag(argv: readonly string[], name: string): boolean {
  return argv.includes(name);
}

function readStateFile(stateFile: string): PersistedStateFile {
  if (!fs.existsSync(stateFile)) {
    throw new Error(`Console state file not found: ${stateFile}`);
  }
  const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PersistedStateFile;
  if (parsed.schemaVersion !== 1) {
    throw new Error(
      `Unsupported console state schemaVersion: ${String((parsed as { schemaVersion?: unknown }).schemaVersion)}`,
    );
  }
  return parsed;
}

function readOrInitStateFile(stateFile: string): PersistedStateFile {
  if (!fs.existsSync(stateFile)) {
    return {
      schemaVersion: 1,
      activeProfileId: null,
      revisionCounter: 1,
      maintenanceMode: false,
      profiles: [],
    };
  }
  return readStateFile(stateFile);
}

function writeStateFileAtomic(stateFile: string, state: PersistedStateFile): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmpPath = `${stateFile}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpPath, stateFile);
}

function defaultCtx(appId = "nicepro-cli"): ExecutionContext {
  return {
    appId,
    profileId: "cli",
    profileRevision: "rev-cli",
    requestId: `cli-${crypto.randomUUID()}`,
    principal: { id: "cli-admin", scopes: ["nicepro.admin", "read", "write"] },
    signal: new AbortController().signal,
  };
}

function parseKeyValuePairs(entries: readonly string[], flagName: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of entries) {
    const eq = item.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid ${flagName} value "${item}"; expected key=value`);
    }
    const key = item.slice(0, eq).trim();
    const val = item.slice(eq + 1).trim();
    if (!key || !val) {
      throw new Error(`Invalid ${flagName} value "${item}"; key and value must be non-empty`);
    }
    out[key] = val;
  }
  return out;
}

function coerceConnectionValue(raw: string): ConnectionParamValue {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(raw) && !raw.startsWith("0")) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

function toProfileSpec(entry: PersistedProfileEntry): ProfileConnectionSpec {
  return {
    id: entry.id,
    appId: entry.appId,
    kind: entry.kind,
    provider: entry.provider,
    ...(entry.transport ? { transport: entry.transport } : {}),
    datasetId: entry.datasetId,
    ...(entry.connection ? { connection: entry.connection } : {}),
    ...(entry.secretRef ? { secretRef: entry.secretRef } : {}),
    ...(entry.secretRefs ? { secretRefs: entry.secretRefs } : {}),
  };
}

function resolveAppManifest(
  profile: PersistedProfileEntry,
  explicitAppId?: string,
): { manifest?: AppManifestEntry; error?: CliResult } {
  if (explicitAppId && explicitAppId !== profile.appId) {
    return {
      error: {
        exitCode: 2,
        output: {
          ok: false,
          error: `App ID mismatch: --app "${explicitAppId}" does not match profile "${profile.id}" appId "${profile.appId}"`,
        },
      },
    };
  }
  const manifest = APP_REGISTRY[profile.appId];
  if (!manifest) {
    return {
      error: {
        exitCode: 1,
        output: {
          ok: false,
          error: `Unknown application "${profile.appId}" in CLI registry (known: ${Object.keys(APP_REGISTRY).join(", ")})`,
        },
      },
    };
  }
  return { manifest };
}

export interface BackupResult {
  readonly ok: true;
  readonly profileId: string;
  readonly appId: string;
  readonly backupDir: string;
  readonly manifest: MigrationManifest;
  readonly pruned: readonly string[];
  readonly retainedCount: number;
}

/**
 * Reusable backup routine (used by `nicepro backup` and P12 scheduled backups):
 * exports a verified migration bundle into a timestamped folder and applies `--keep <n>` retention.
 */
export async function runBackup(options: {
  readonly stateFile: string;
  readonly profileId: string;
  readonly outDir: string;
  readonly keep?: number;
  readonly filesDir?: string;
  readonly secretResolver?: SecretResolver;
  readonly explicitAppId?: string;
}): Promise<BackupResult> {
  const state = readStateFile(options.stateFile);
  const profile = state.profiles.find((p) => p.id === options.profileId);
  if (!profile) {
    throw new Error(`Profile "${options.profileId}" not found in state file`);
  }
  if (options.explicitAppId && options.explicitAppId !== profile.appId) {
    throw new Error(
      `App ID mismatch: --app "${options.explicitAppId}" does not match profile appId "${profile.appId}"`,
    );
  }
  const manifestEntry = APP_REGISTRY[profile.appId];
  if (!manifestEntry) {
    throw new Error(`Unknown application "${profile.appId}" in registry`);
  }

  const secretResolver = options.secretResolver ?? new DefaultSecretResolver({ env: process.env });
  const provider = await createSqlProviderFromProfile(toProfileSpec(profile), secretResolver);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const shortId = crypto.randomBytes(3).toString("hex");
  const safeProf = profile.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const prefix = `backup-${safeProf}-`;
  const backupDir = path.join(path.resolve(options.outDir), `${prefix}${stamp}-${shortId}`);
  const fileStorage = options.filesDir ? new FilesystemFileStorage({ rootDir: options.filesDir }) : undefined;

  try {
    fs.mkdirSync(path.resolve(options.outDir), { recursive: true });
    await exportMigrationBundle({
      provider,
      appId: manifestEntry.appId,
      logicalSchemaVersion: manifestEntry.schemaVersion,
      entities: manifestEntry.entities,
      entityOrder: manifestEntry.entityOrder,
      bundleDir: backupDir,
      ...(fileStorage ? { fileStorage } : {}),
      ctx: defaultCtx(manifestEntry.appId),
    });
  } finally {
    await provider.close().catch(() => undefined);
  }

  const verified = verifyMigrationBundle({
    bundleDir: backupDir,
    expectedAppId: manifestEntry.appId,
    expectedSchemaVersion: manifestEntry.schemaVersion,
  });

  const pruned: string[] = [];
  const allBackups = fs
    .readdirSync(path.resolve(options.outDir), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
    .map((d) => d.name)
    .sort(); // ISO timestamp prefix sorts chronologically

  if (options.keep !== undefined && options.keep > 0 && allBackups.length > options.keep) {
    const toRemove = allBackups.slice(0, allBackups.length - options.keep);
    for (const name of toRemove) {
      const full = path.join(path.resolve(options.outDir), name);
      fs.rmSync(full, { recursive: true, force: true });
      pruned.push(name);
    }
  }

  return {
    ok: true,
    profileId: profile.id,
    appId: manifestEntry.appId,
    backupDir,
    manifest: verified.manifest,
    pruned,
    retainedCount: allBackups.length - pruned.length,
  };
}

export function runCli(argv: readonly string[]): CliResult {
  const [cmd, sub, target] = argv;

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help" || hasFlag(argv, "--help")) {
    return { exitCode: 0, output: CLI_HELP };
  }

  if (cmd === "config" && sub === "validate") {
    if (!target) {
      return {
        exitCode: 2,
        output: { command: "config validate", error: "Usage: nicepro config validate <file> [--draft]" },
      };
    }
    const mode = hasFlag(argv, "--draft") ? "draft" : "runtime";
    const res = validateYamlFile(target, { mode });
    return {
      exitCode: res.valid ? 0 : 1,
      output: { command: "config validate", file: target, mode, ...res },
    };
  }

  if (cmd === "migrate" && sub === "verify") {
    if (!target) {
      return {
        exitCode: 2,
        output: { command: "migrate verify", error: "Usage: nicepro migrate verify <bundleDir> [--app <appId>]" },
      };
    }
    try {
      const appId = getFlagValue(argv, "--app");
      const schemaRaw = getFlagValue(argv, "--schema");
      const res = verifyMigrationBundle({
        bundleDir: target,
        ...(appId ? { expectedAppId: appId } : {}),
        ...(schemaRaw !== undefined ? { expectedSchemaVersion: Number(schemaRaw) } : {}),
      });
      return {
        exitCode: 0,
        output: { command: "migrate verify", bundleDir: target, ok: true, manifest: res.manifest },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "migrate verify",
          bundleDir: target,
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  if (cmd === "profile" && sub === "list") {
    const stateFile = getFlagValue(argv, "--state");
    if (!stateFile) {
      return { exitCode: 2, output: { command: "profile list", error: "--state <file> is required" } };
    }
    try {
      const state = readStateFile(stateFile);
      return {
        exitCode: 0,
        output: {
          command: "profile list",
          activeProfileId: state.activeProfileId,
          profileRevision: `rev-${state.revisionCounter}`,
          maintenanceMode: state.maintenanceMode,
          profiles: redactValue(state.profiles),
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "profile list",
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  if (cmd === "profile" && sub === "save") {
    const profileId = target && !target.startsWith("--") ? target : getFlagValue(argv, "--id");
    const stateFile = getFlagValue(argv, "--state");
    const appId = getFlagValue(argv, "--app");
    const provider = getFlagValue(argv, "--provider");
    const datasetId = getFlagValue(argv, "--dataset") ?? getFlagValue(argv, "--dataset-id");
    const kind = (getFlagValue(argv, "--kind") ?? (provider === "http" ? "http" : "sql")) as "sql" | "http";
    const transport = getFlagValue(argv, "--transport");
    const legacySecretRef = getFlagValue(argv, "--legacy-secret-ref");

    if (!profileId || !stateFile || !appId || !provider || !datasetId) {
      return {
        exitCode: 2,
        output: {
          command: "profile save",
          error:
            "Usage: nicepro profile save <id> --state <file> --app <appId> --provider <sqlite|postgres|libsql|d1|http> --dataset <datasetId> [--connection k=v] [--secret-ref k=env:VAR]",
        },
      };
    }
    if (!VALID_PROVIDERS.has(provider)) {
      return {
        exitCode: 2,
        output: { command: "profile save", error: `Unsupported provider "${provider}"` },
      };
    }

    // Reject obvious plaintext secret flags
    for (const forbidden of ["--password", "--token", "--dsn", "--secret", "--connection-string"]) {
      if (hasFlag(argv, forbidden)) {
        return {
          exitCode: 2,
          output: {
            command: "profile save",
            error: `Plaintext secret flag "${forbidden}" is forbidden; use --secret-ref key=env:VAR instead`,
          },
        };
      }
    }

    try {
      const rawConn = parseKeyValuePairs(getAllFlagValues(argv, "--connection"), "--connection");
      const coercedConn: Record<string, ConnectionParamValue> = {};
      for (const [k, v] of Object.entries(rawConn)) {
        coercedConn[k] = coerceConnectionValue(v);
      }
      const cleanConn =
        Object.keys(coercedConn).length > 0 ? assertSafeConnectionParams(coercedConn) : undefined;

      const rawSecretRefs = parseKeyValuePairs(getAllFlagValues(argv, "--secret-ref"), "--secret-ref");
      const cleanSecretRefs =
        Object.keys(rawSecretRefs).length > 0 ? assertValidSecretRefs(rawSecretRefs) : undefined;

      const state = readOrInitStateFile(stateFile);
      const entry: PersistedProfileEntry = {
        id: profileId,
        appId,
        kind,
        provider: provider as PersistedProfileEntry["provider"],
        ...(transport ? { transport } : {}),
        datasetId,
        ...(cleanConn ? { connection: cleanConn } : {}),
        ...(legacySecretRef ? { secretRef: legacySecretRef } : {}),
        ...(cleanSecretRefs ? { secretRefs: cleanSecretRefs } : {}),
        secretConfigured: Boolean(legacySecretRef || cleanSecretRefs),
        verified: false,
      };

      const nextProfiles = [...state.profiles.filter((p) => p.id !== profileId), entry];
      writeStateFileAtomic(stateFile, { ...state, profiles: nextProfiles });
      return {
        exitCode: 0,
        output: {
          command: "profile save",
          ok: true,
          profile: redactValue(entry),
        },
      };
    } catch (err) {
      return {
        exitCode: 2,
        output: {
          command: "profile save",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  if (cmd === "profile" && sub === "activate") {
    const stateFile = getFlagValue(argv, "--state");
    const confirmDatasetId = getFlagValue(argv, "--confirm-dataset");
    if (!target || target.startsWith("--") || !stateFile || !confirmDatasetId) {
      return {
        exitCode: 2,
        output: {
          command: "profile activate",
          error: "Usage: nicepro profile activate <profileId> --confirm-dataset <datasetId> --state <file>",
        },
      };
    }
    try {
      const state = readStateFile(stateFile);
      const prof = state.profiles.find((p) => p.id === target);
      if (!prof) {
        return { exitCode: 1, output: { command: "profile activate", error: `Profile "${target}" not found` } };
      }
      if (!prof.verified) {
        return {
          exitCode: 1,
          output: {
            command: "profile activate",
            error: `Profile "${target}" must pass diagnosis/verification before activation`,
          },
        };
      }
      if (prof.datasetId !== confirmDatasetId) {
        return {
          exitCode: 1,
          output: {
            command: "profile activate",
            error: `Dataset confirmation mismatch: expected "${prof.datasetId}", got "${confirmDatasetId}"`,
          },
        };
      }
      const nextRev = state.revisionCounter + 1;
      const nextState: PersistedStateFile = {
        ...state,
        activeProfileId: target,
        revisionCounter: nextRev,
      };
      writeStateFileAtomic(stateFile, nextState);
      return {
        exitCode: 0,
        output: {
          command: "profile activate",
          ok: true,
          activeProfileId: target,
          profileRevision: `rev-${nextRev}`,
          notice:
            "State file updated only. Running services are NOT hot-switched by CLI; activate via Console or restart the service for this change to take effect.",
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "profile activate",
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  if (cmd === "doctor") {
    const stateFile = getFlagValue(argv, "--state");
    if (!stateFile) {
      return { exitCode: 2, output: { command: "doctor", error: "--state <file> is required" } };
    }
    try {
      const state = readStateFile(stateFile);
      const active = state.profiles.find((p) => p.id === state.activeProfileId) ?? null;
      const issues: string[] = [];
      if (state.profiles.length === 0) {
        issues.push("No profiles configured");
      }
      if (state.activeProfileId && !active) {
        issues.push(`Active profile "${state.activeProfileId}" is missing from profiles list`);
      }
      if (active && !active.verified) {
        issues.push(`Active profile "${active.id}" is not verified`);
      }
      return {
        exitCode: issues.length === 0 ? 0 : 1,
        output: {
          command: "doctor",
          ok: issues.length === 0,
          activeProfileId: state.activeProfileId,
          maintenanceMode: state.maintenanceMode,
          profileCount: state.profiles.length,
          verifiedCount: state.profiles.filter((p) => p.verified).length,
          issues,
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "doctor",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  if (cmd === "init") {
    const appId = sub && !sub.startsWith("--") ? sub : undefined;
    if (!appId) {
      return {
        exitCode: 2,
        output: {
          command: "init",
          error: "Usage: nicepro init <appId> [--dir applications/<appId>]",
        },
      };
    }
    const targetDir = getFlagValue(argv, "--dir") ?? path.join("applications", appId);
    try {
      const res = scaffoldAppPack({ appId, targetDir });
      return { exitCode: 0, output: { command: "init", ...res } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "init",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  if (cmd === "gen" && sub === "client") {
    const appId = getFlagValue(argv, "--app");
    const outFile = getFlagValue(argv, "--out");
    if (!appId || !outFile) {
      return {
        exitCode: 2,
        output: {
          command: "gen client",
          error: "Usage: nicepro gen client --app <appId> --out <file.ts>",
        },
      };
    }
    const manifest = APP_REGISTRY[appId];
    if (!manifest) {
      return {
        exitCode: 1,
        output: {
          command: "gen client",
          ok: false,
          error: `Unknown app "${appId}" (known: ${Object.keys(APP_REGISTRY).join(", ")})`,
        },
      };
    }
    try {
      const absOut = path.resolve(outFile);
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      const src = generateTypedClientSource(manifest);
      fs.writeFileSync(absOut, src, "utf8");
      return {
        exitCode: 0,
        output: {
          command: "gen client",
          ok: true,
          appId,
          outFile: absOut,
          routeCount: manifest.routes.length,
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "gen client",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  return {
    exitCode: 2,
    output: {
      error: "Unknown command or invalid arguments. Run `nicepro --help` for usage.",
      commands: CLI_HELP.commands,
    },
  };
}

export async function runCliAsync(argv: readonly string[], deps: CliAsyncDeps = {}): Promise<CliResult> {
  const [cmd, sub, target] = argv;
  const secretResolver = deps.secretResolver ?? new DefaultSecretResolver({ env: process.env });

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help" || hasFlag(argv, "--help")) {
    return { exitCode: 0, output: CLI_HELP };
  }

  // `nicepro profile diagnose <id> --state <file>`
  if (cmd === "profile" && sub === "diagnose") {
    const stateFile = getFlagValue(argv, "--state");
    if (!target || target.startsWith("--") || !stateFile) {
      return {
        exitCode: 2,
        output: {
          command: "profile diagnose",
          error: "Usage: nicepro profile diagnose <profileId> --state <file>",
        },
      };
    }
    try {
      const state = readStateFile(stateFile);
      const prof = state.profiles.find((p) => p.id === target);
      if (!prof) {
        return { exitCode: 1, output: { command: "profile diagnose", ok: false, error: `Profile "${target}" not found` } };
      }
      const desc = await diagnoseProfileWithFactory(toProfileSpec(prof), secretResolver, { timeoutMs: 10_000 });
      const updated = state.profiles.map((p) =>
        p.id === target ? { ...p, verified: true, description: desc } : p,
      );
      writeStateFileAtomic(stateFile, { ...state, profiles: updated });
      return {
        exitCode: 0,
        output: {
          command: "profile diagnose",
          ok: true,
          profileId: target,
          description: redactValue(desc),
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "profile diagnose",
          ok: false,
          profileId: target,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  // `nicepro db init --state <file> --profile <id>`
  if (cmd === "db" && sub === "init") {
    const stateFile = getFlagValue(argv, "--state");
    const profileId = getFlagValue(argv, "--profile");
    const explicitAppId = getFlagValue(argv, "--app");
    if (!stateFile || !profileId) {
      return {
        exitCode: 2,
        output: {
          command: "db init",
          error: "Usage: nicepro db init --state <file> --profile <id>",
        },
      };
    }
    let provider: SqlProvider | null = null;
    try {
      const state = readStateFile(stateFile);
      const prof = state.profiles.find((p) => p.id === profileId);
      if (!prof) {
        return { exitCode: 1, output: { command: "db init", ok: false, error: `Profile "${profileId}" not found` } };
      }
      if (prof.kind !== "sql") {
        return {
          exitCode: 2,
          output: {
            command: "db init",
            ok: false,
            error: `Profile "${profileId}" is not a SQL profile; schema initialization only applies to SQL databases`,
          },
        };
      }
      const resolved = resolveAppManifest(prof, explicitAppId);
      if (resolved.error) return resolved.error;
      const app = resolved.manifest!;
      provider = await createSqlProviderFromProfile(toProfileSpec(prof), secretResolver);
      const desc = await provider.describe();
      const dialect: SqlDialectFamily = desc.provider === "postgres" ? "postgres" : "sqlite-family";
      await app.initializeSchema(provider, dialect);
      return {
        exitCode: 0,
        output: {
          command: "db init",
          ok: true,
          profileId: prof.id,
          appId: app.appId,
          dialect,
          provider: desc.provider,
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "db init",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    } finally {
      if (provider) await provider.close().catch(() => undefined);
    }
  }

  // `nicepro doctor --state <file> [--profile <id>]`
  if (cmd === "doctor") {
    if (deps.targetProvider) {
      try {
        const desc = await deps.targetProvider.describe();
        const stateFile = getFlagValue(argv, "--state");
        const stateCheck = stateFile ? runCli(argv) : { exitCode: 0, output: {} };
        return {
          exitCode: stateCheck.exitCode,
          output: {
            command: "doctor",
            ok: stateCheck.exitCode === 0,
            liveBackend: redactValue(desc),
            ...(stateFile ? { state: stateCheck.output } : {}),
          },
        };
      } catch (err) {
        return {
          exitCode: 1,
          output: {
            command: "doctor",
            ok: false,
            error: redactString(err instanceof Error ? err.message : String(err)),
          },
        };
      }
    }

    const stateFile = getFlagValue(argv, "--state");
    if (!stateFile) {
      return { exitCode: 2, output: { command: "doctor", error: "--state <file> is required" } };
    }
    try {
      const state = readStateFile(stateFile);
      const profileId = getFlagValue(argv, "--profile") ?? state.activeProfileId;
      if (!profileId) {
        const base = runCli(argv);
        return base;
      }
      const prof = state.profiles.find((p) => p.id === profileId);
      if (!prof) {
        return {
          exitCode: 1,
          output: { command: "doctor", ok: false, error: `Profile "${profileId}" not found` },
        };
      }
      const desc = await diagnoseProfileWithFactory(toProfileSpec(prof), secretResolver, { timeoutMs: 10_000 });
      return {
        exitCode: 0,
        output: {
          command: "doctor",
          ok: true,
          profileId: prof.id,
          appId: prof.appId,
          activeProfileId: state.activeProfileId,
          maintenanceMode: state.maintenanceMode,
          liveBackend: redactValue(desc),
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "doctor",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  // `nicepro migrate plan`
  if (cmd === "migrate" && sub === "plan") {
    const bundleDir = getFlagValue(argv, "--bundle");
    const confirmDataset = getFlagValue(argv, "--confirm-dataset");
    const explicitAppId = getFlagValue(argv, "--app");
    const stateFile = getFlagValue(argv, "--state");
    const profileId = getFlagValue(argv, "--profile");

    if (!bundleDir || !confirmDataset) {
      return {
        exitCode: 2,
        output: {
          command: "migrate plan",
          error: "Usage: nicepro migrate plan --state <file> --profile <targetId> --bundle <dir> --confirm-dataset <id>",
        },
      };
    }

    if (deps.targetProvider) {
      try {
        const plan = await planMigration({
          bundleDir,
          targetProvider: deps.targetProvider,
          confirmTargetDatasetId: confirmDataset,
          ...(explicitAppId ? { expectedAppId: explicitAppId } : {}),
        });
        return { exitCode: 0, output: { command: "migrate plan", ...plan } };
      } catch (err) {
        return {
          exitCode: 1,
          output: {
            command: "migrate plan",
            ok: false,
            error: redactString(err instanceof Error ? err.message : String(err)),
          },
        };
      }
    }

    if (!stateFile || !profileId) {
      return {
        exitCode: 2,
        output: {
          command: "migrate plan",
          error: "Requires --state <file> and --profile <targetId> (or injected targetProvider)",
        },
      };
    }

    let provider: SqlProvider | null = null;
    try {
      const state = readStateFile(stateFile);
      const prof = state.profiles.find((p) => p.id === profileId);
      if (!prof) {
        return { exitCode: 1, output: { command: "migrate plan", ok: false, error: `Profile "${profileId}" not found` } };
      }
      const resolved = resolveAppManifest(prof, explicitAppId);
      if (resolved.error) return resolved.error;
      provider = await createSqlProviderFromProfile(toProfileSpec(prof), secretResolver);
      const plan = await planMigration({
        bundleDir,
        targetProvider: provider,
        confirmTargetDatasetId: confirmDataset,
        expectedAppId: prof.appId,
      });
      return { exitCode: 0, output: { command: "migrate plan", ...plan } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "migrate plan",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    } finally {
      if (provider) await provider.close().catch(() => undefined);
    }
  }

  // `nicepro migrate export`
  if (cmd === "migrate" && sub === "export") {
    const bundleDir = getFlagValue(argv, "--bundle");
    const explicitAppId = getFlagValue(argv, "--app");
    const stateFile = getFlagValue(argv, "--state");
    const profileId = getFlagValue(argv, "--profile");
    const filesDir = getFlagValue(argv, "--files-dir");

    if (!bundleDir) {
      return {
        exitCode: 2,
        output: {
          command: "migrate export",
          error: "Usage: nicepro migrate export --state <file> --profile <id> --bundle <dir>",
        },
      };
    }

    if (deps.sourceProvider && deps.entities && deps.entityOrder && explicitAppId) {
      const schemaVer = Number(getFlagValue(argv, "--schema") ?? "1");
      try {
        const manifest = await exportMigrationBundle({
          provider: deps.sourceProvider,
          appId: explicitAppId,
          logicalSchemaVersion: schemaVer,
          entities: deps.entities,
          entityOrder: deps.entityOrder,
          bundleDir,
          ...(deps.fileStorage ? { fileStorage: deps.fileStorage } : {}),
          ctx: deps.ctx ?? defaultCtx(explicitAppId),
        });
        return { exitCode: 0, output: { command: "migrate export", ok: true, manifest } };
      } catch (err) {
        return {
          exitCode: 1,
          output: {
            command: "migrate export",
            ok: false,
            error: redactString(err instanceof Error ? err.message : String(err)),
          },
        };
      }
    }

    if (!stateFile || !profileId) {
      return {
        exitCode: 2,
        output: {
          command: "migrate export",
          error: "Requires --state <file> and --profile <id>",
        },
      };
    }

    let provider: SqlProvider | null = null;
    try {
      const state = readStateFile(stateFile);
      const prof = state.profiles.find((p) => p.id === profileId);
      if (!prof) {
        return { exitCode: 1, output: { command: "migrate export", ok: false, error: `Profile "${profileId}" not found` } };
      }
      const resolved = resolveAppManifest(prof, explicitAppId);
      if (resolved.error) return resolved.error;
      const app = resolved.manifest!;
      provider = await createSqlProviderFromProfile(toProfileSpec(prof), secretResolver);
      const fileStorage =
        deps.fileStorage ?? (filesDir ? new FilesystemFileStorage({ rootDir: filesDir }) : undefined);
      const manifest = await exportMigrationBundle({
        provider,
        appId: app.appId,
        logicalSchemaVersion: app.schemaVersion,
        entities: app.entities,
        entityOrder: app.entityOrder,
        bundleDir,
        ...(fileStorage ? { fileStorage } : {}),
        ctx: deps.ctx ?? defaultCtx(app.appId),
      });
      return { exitCode: 0, output: { command: "migrate export", ok: true, manifest } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "migrate export",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    } finally {
      if (provider) await provider.close().catch(() => undefined);
    }
  }

  // `nicepro migrate import`
  if (cmd === "migrate" && sub === "import") {
    const bundleDir = getFlagValue(argv, "--bundle");
    const explicitAppId = getFlagValue(argv, "--app");
    const stateFile = getFlagValue(argv, "--state");
    const profileId = getFlagValue(argv, "--profile");
    const checkpointFile = getFlagValue(argv, "--checkpoint");
    const resume = hasFlag(argv, "--resume");
    const initSchema = hasFlag(argv, "--init-schema");
    const filesDir = getFlagValue(argv, "--files-dir");

    if (!bundleDir) {
      return {
        exitCode: 2,
        output: {
          command: "migrate import",
          error:
            "Usage: nicepro migrate import --state <file> --profile <targetId> --bundle <dir> [--checkpoint <file>] [--resume] [--init-schema]",
        },
      };
    }

    if (deps.targetProvider && deps.targetDialect && deps.entities && explicitAppId) {
      const schemaVer = Number(getFlagValue(argv, "--schema") ?? "1");
      try {
        const res = await importMigrationBundle({
          targetProvider: deps.targetProvider,
          targetDialect: deps.targetDialect,
          appId: explicitAppId,
          logicalSchemaVersion: schemaVer,
          entities: deps.entities,
          bundleDir,
          ...(deps.targetFileStorage ? { targetFileStorage: deps.targetFileStorage } : {}),
          ...(checkpointFile ? { checkpointFile } : {}),
          resume,
          ctx: deps.ctx ?? defaultCtx(explicitAppId),
        });
        return { exitCode: 0, output: { command: "migrate import", ok: true, ...res } };
      } catch (err) {
        return {
          exitCode: 1,
          output: {
            command: "migrate import",
            ok: false,
            error: redactString(err instanceof Error ? err.message : String(err)),
          },
        };
      }
    }

    if (!stateFile || !profileId) {
      return {
        exitCode: 2,
        output: {
          command: "migrate import",
          error: "Requires --state <file> and --profile <targetId>",
        },
      };
    }

    let provider: SqlProvider | null = null;
    try {
      const state = readStateFile(stateFile);
      const prof = state.profiles.find((p) => p.id === profileId);
      if (!prof) {
        return { exitCode: 1, output: { command: "migrate import", ok: false, error: `Profile "${profileId}" not found` } };
      }
      const resolved = resolveAppManifest(prof, explicitAppId);
      if (resolved.error) return resolved.error;
      const app = resolved.manifest!;
      provider = await createSqlProviderFromProfile(toProfileSpec(prof), secretResolver);
      const desc = await provider.describe();
      const targetDialect: SqlDialectFamily =
        desc.provider === "postgres" ? "postgres" : "sqlite-family";

      if (initSchema) {
        await app.initializeSchema(provider, targetDialect);
      }

      const targetFileStorage =
        deps.targetFileStorage ?? (filesDir ? new FilesystemFileStorage({ rootDir: filesDir }) : undefined);
      const res = await importMigrationBundle({
        targetProvider: provider,
        targetDialect,
        appId: app.appId,
        logicalSchemaVersion: app.schemaVersion,
        entities: app.entities,
        bundleDir,
        ...(targetFileStorage ? { targetFileStorage } : {}),
        ...(checkpointFile ? { checkpointFile } : {}),
        resume,
        ctx: deps.ctx ?? defaultCtx(app.appId),
      });
      return { exitCode: 0, output: { command: "migrate import", ok: true, ...res } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "migrate import",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    } finally {
      if (provider) await provider.close().catch(() => undefined);
    }
  }

  // `nicepro backup --state <file> --profile <id> --out <dir> [--keep <n>]`
  if (cmd === "backup") {
    const stateFile = getFlagValue(argv, "--state");
    const profileId = getFlagValue(argv, "--profile");
    const outDir = getFlagValue(argv, "--out");
    const keepRaw = getFlagValue(argv, "--keep");
    const filesDir = getFlagValue(argv, "--files-dir");
    const explicitAppId = getFlagValue(argv, "--app");

    if (!stateFile || !profileId || !outDir) {
      return {
        exitCode: 2,
        output: {
          command: "backup",
          error: "Usage: nicepro backup --state <file> --profile <id> --out <dir> [--keep <n>]",
        },
      };
    }
    let keep: number | undefined;
    if (keepRaw !== undefined) {
      keep = Number(keepRaw);
      if (!Number.isInteger(keep) || keep < 1) {
        return {
          exitCode: 2,
          output: { command: "backup", error: `--keep must be a positive integer, got "${keepRaw}"` },
        };
      }
    }
    try {
      const res = await runBackup({
        stateFile,
        profileId,
        outDir,
        ...(keep !== undefined ? { keep } : {}),
        ...(filesDir ? { filesDir } : {}),
        ...(explicitAppId ? { explicitAppId } : {}),
        secretResolver,
      });
      return { exitCode: 0, output: { command: "backup", ...res } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "backup",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  // `nicepro cockpit [--port 8788] [--open]`
  if (cmd === "cockpit") {
    const portRaw = getFlagValue(argv, "--port");
    const open = hasFlag(argv, "--open") || hasFlag(argv, "-o");
    let port: number | undefined;
    if (portRaw !== undefined) {
      port = Number.parseInt(portRaw, 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return {
          exitCode: 2,
          output: { command: "cockpit", error: `--port must be 1..65535, got "${portRaw}"` },
        };
      }
    }
    try {
      const running = await startCockpitServer({
        ...(port !== undefined ? { port } : {}),
        open,
      });
      if (running.alreadyRunning) {
        return {
          exitCode: 0,
          output: {
            command: "cockpit",
            ok: true,
            alreadyRunning: true,
            url: running.url,
            opened: open,
          },
        };
      }
      await new Promise<void>((resolve) => {
        const shutdown = async () => {
          await running.close().catch(() => undefined);
          resolve();
        };
        process.once("SIGINT", () => void shutdown());
        process.once("SIGTERM", () => void shutdown());
      });
      return { exitCode: 0, output: { command: "cockpit", ok: true, stopped: true } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "cockpit",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  // `nicepro serve --config <file> [--dev]`
  if (cmd === "serve") {
    const configFile = getFlagValue(argv, "--config") ?? (sub && !sub.startsWith("--") ? sub : undefined);
    if (!configFile) {
      return {
        exitCode: 2,
        output: {
          command: "serve",
          error: "Usage: nicepro serve --config <nicepro.deploy.json> [--dev]",
        },
      };
    }
    try {
      const cfg = loadDeployConfigFile(configFile);
      const effectiveCfg = hasFlag(argv, "--dev") ? { ...cfg, mode: "development" as const } : cfg;
      const running = await startNiceProServer({ config: effectiveCfg, secretResolver });
      await new Promise<void>((resolve) => {
        const shutdown = async () => {
          await running.close().catch(() => undefined);
          resolve();
        };
        process.once("SIGINT", () => void shutdown());
        process.once("SIGTERM", () => void shutdown());
      });
      return { exitCode: 0, output: { command: "serve", ok: true, stopped: true } };
    } catch (err) {
      return {
        exitCode: 1,
        output: {
          command: "serve",
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
      };
    }
  }

  return runCli(argv);
}

// Auto-execute when run directly as a standalone binary: `node apps/cli/dist/index.js ...`
function isExecutedAsMain(): boolean {
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) return false;
  try {
    const argvReal = fs.realpathSync(path.resolve(process.argv[1]));
    const moduleReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return pathToFileURL(argvReal).href === pathToFileURL(moduleReal).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedAsMain()) {
  runCliAsync(process.argv.slice(2))
    .then((res) => {
      process.stdout.write(`${JSON.stringify(redactValue(res.output), null, 2)}\n`);
      process.exitCode = res.exitCode;
    })
    .catch((err: unknown) => {
      const msg = redactString(err instanceof Error ? err.message : String(err));
      process.stderr.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      process.exitCode = 1;
    });
}
