import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateYamlFile } from "@nicepro/config";
import {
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
} from "@nicepro/migration";
import type { EntityDefinition, SqlDialectFamily } from "@nicepro/query";

export interface CliResult {
  readonly exitCode: number;
  readonly output: Record<string, unknown>;
}

interface PersistedProfileEntry {
  readonly id: string;
  readonly appId: string;
  readonly kind: "sql" | "http";
  readonly provider: string;
  readonly transport?: string;
  readonly datasetId: string;
  readonly secretRef?: string;
  readonly secretConfigured: boolean;
  readonly verified: boolean;
}

interface PersistedStateFile {
  readonly schemaVersion: 1;
  readonly activeProfileId: string | null;
  readonly revisionCounter: number;
  readonly maintenanceMode: boolean;
  readonly profiles: readonly PersistedProfileEntry[];
}

export interface CliAsyncDeps {
  readonly sourceProvider?: SqlProvider;
  readonly targetProvider?: SqlProvider;
  readonly targetDialect?: SqlDialectFamily;
  readonly entities?: Readonly<Record<string, EntityDefinition>>;
  readonly entityOrder?: readonly string[];
  readonly fileStorage?: FileStorage;
  readonly targetFileStorage?: FileStorage;
  readonly ctx?: ExecutionContext;
}

function getFlagValue(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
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
    throw new Error(`Unsupported console state schemaVersion: ${String((parsed as { schemaVersion?: unknown }).schemaVersion)}`);
  }
  return parsed;
}

function writeStateFileAtomic(stateFile: string, state: PersistedStateFile): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmpPath = `${stateFile}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmpPath, stateFile);
}

function defaultCtx(): ExecutionContext {
  return {
    appId: "nicepro-cli",
    profileId: "cli",
    profileRevision: "rev-cli",
    requestId: `cli-${crypto.randomUUID()}`,
    principal: { id: "cli-admin", scopes: ["nicepro.admin", "read", "write"] },
    signal: new AbortController().signal,
  };
}

export function runCli(argv: readonly string[]): CliResult {
  const [cmd, sub, target] = argv;

  if (cmd === "config" && sub === "validate" && target) {
    const mode = hasFlag(argv, "--draft") ? "draft" : "runtime";
    const res = validateYamlFile(target, { mode });
    return {
      exitCode: res.valid ? 0 : 1,
      output: { command: "config validate", file: target, mode, ...res },
    };
  }

  if (cmd === "migrate" && sub === "verify" && target) {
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
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  if (cmd === "profile" && sub === "list") {
    const stateFile = getFlagValue(argv, "--state");
    if (!stateFile) {
      return { exitCode: 1, output: { command: "profile list", error: "--state <file> is required" } };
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
        output: { command: "profile list", error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (cmd === "profile" && sub === "activate" && target) {
    const stateFile = getFlagValue(argv, "--state");
    const confirmDatasetId = getFlagValue(argv, "--confirm-dataset");
    if (!stateFile || !confirmDatasetId) {
      return {
        exitCode: 1,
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
          activeProfileId: target,
          profileRevision: `rev-${nextRev}`,
        },
      };
    } catch (err) {
      return {
        exitCode: 1,
        output: { command: "profile activate", error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (cmd === "doctor") {
    const stateFile = getFlagValue(argv, "--state");
    if (!stateFile) {
      return { exitCode: 1, output: { command: "doctor", error: "--state <file> is required" } };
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
        output: { command: "doctor", ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  return {
    exitCode: 1,
    output: {
      error:
        "Usage: nicepro config validate <file> [--draft] | nicepro migrate verify <bundleDir> | nicepro migrate plan|export|import ... | nicepro profile list|activate ... | nicepro doctor --state <file>",
    },
  };
}

export async function runCliAsync(argv: readonly string[], deps: CliAsyncDeps = {}): Promise<CliResult> {
  const [cmd, sub] = argv;
  const ctx = deps.ctx ?? defaultCtx();

  if (cmd === "doctor" && deps.targetProvider) {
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
        output: { command: "doctor", ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (cmd === "migrate" && sub === "plan") {
    const bundleDir = getFlagValue(argv, "--bundle");
    const confirmDataset = getFlagValue(argv, "--confirm-dataset");
    const appId = getFlagValue(argv, "--app");
    if (!bundleDir || !confirmDataset || !deps.targetProvider) {
      return {
        exitCode: 1,
        output: {
          command: "migrate plan",
          error: "Requires --bundle <dir>, --confirm-dataset <datasetId>, and targetProvider",
        },
      };
    }
    try {
      const plan = await planMigration({
        bundleDir,
        targetProvider: deps.targetProvider,
        confirmTargetDatasetId: confirmDataset,
        ...(appId ? { expectedAppId: appId } : {}),
      });
      return { exitCode: 0, output: { command: "migrate plan", ...plan } };
    } catch (err) {
      return {
        exitCode: 1,
        output: { command: "migrate plan", ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (cmd === "migrate" && sub === "export") {
    const bundleDir = getFlagValue(argv, "--bundle");
    const appId = getFlagValue(argv, "--app");
    const schemaVer = Number(getFlagValue(argv, "--schema") ?? "1");
    if (!bundleDir || !appId || !deps.sourceProvider || !deps.entities || !deps.entityOrder) {
      return {
        exitCode: 1,
        output: {
          command: "migrate export",
          error: "Requires --bundle <dir>, --app <appId>, sourceProvider, entities, and entityOrder",
        },
      };
    }
    try {
      const manifest = await exportMigrationBundle({
        provider: deps.sourceProvider,
        appId,
        logicalSchemaVersion: schemaVer,
        entities: deps.entities,
        entityOrder: deps.entityOrder,
        bundleDir,
        ...(deps.fileStorage ? { fileStorage: deps.fileStorage } : {}),
        ctx,
      });
      return { exitCode: 0, output: { command: "migrate export", ok: true, manifest } };
    } catch (err) {
      return {
        exitCode: 1,
        output: { command: "migrate export", ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (cmd === "migrate" && sub === "import") {
    const bundleDir = getFlagValue(argv, "--bundle");
    const appId = getFlagValue(argv, "--app");
    const schemaVer = Number(getFlagValue(argv, "--schema") ?? "1");
    const checkpointFile = getFlagValue(argv, "--checkpoint");
    const resume = hasFlag(argv, "--resume");
    if (!bundleDir || !appId || !deps.targetProvider || !deps.targetDialect || !deps.entities) {
      return {
        exitCode: 1,
        output: {
          command: "migrate import",
          error: "Requires --bundle <dir>, --app <appId>, targetProvider, targetDialect, and entities",
        },
      };
    }
    try {
      const res = await importMigrationBundle({
        targetProvider: deps.targetProvider,
        targetDialect: deps.targetDialect,
        appId,
        logicalSchemaVersion: schemaVer,
        entities: deps.entities,
        bundleDir,
        ...(deps.targetFileStorage ? { targetFileStorage: deps.targetFileStorage } : {}),
        ...(checkpointFile ? { checkpointFile } : {}),
        resume,
        ctx,
      });
      return { exitCode: 0, output: { command: "migrate import", ok: true, ...res } };
    } catch (err) {
      return {
        exitCode: 1,
        output: { command: "migrate import", ok: false, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  return runCli(argv);
}
