import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import {
  NiceProError,
  parseSecretRef,
  redactString,
  redactValue,
  type AuthVerifier,
  type ConnectorDescription,
  type ProviderDescription,
} from "@nicepro/core";
import { validateConfigDocument } from "@nicepro/config";
import { verifyMigrationBundle, type MigrationManifest } from "@nicepro/migration";
import {
  assertSafeConnectionParams,
  assertValidSecretRefs,
  type ConnectionParamValue,
} from "@nicepro/provider-factory";

export interface ManagedProfile {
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
  readonly description?: ProviderDescription | ConnectorDescription;
}

export interface ConsoleAuditEntry {
  readonly timestamp: string;
  readonly action: "save_profile" | "diagnose" | "init_schema" | "activate" | "maintenance" | "verify_bundle";
  readonly profileId?: string;
  readonly datasetId?: string;
  readonly outcome: "success" | "failed" | "rolled_back";
  readonly profileRevision?: string;
  readonly detail?: string;
}

export interface RuntimeStatusSnapshot {
  readonly active: boolean;
  readonly appId: string;
  readonly profileId: string | null;
  readonly profileRevision: string | null;
  readonly provider: string | null;
  readonly transport: string | null;
  readonly dialect?: string | null;
  readonly backendId: string | null;
  readonly datasetId: string | null;
  readonly maintenanceMode: boolean;
  readonly inFlightRequests?: number;
  readonly description?: ProviderDescription | null;
}

export interface MigrationVerificationRecord {
  readonly bundleDir: string;
  readonly verifiedAt: string;
  readonly ok: boolean;
  readonly exportId?: string;
  readonly appId?: string;
  readonly canonicalDigest?: string;
  readonly error?: string;
}

export interface BackupStatusSnapshot {
  readonly timestamp: string;
  readonly ok: boolean;
  readonly profileId?: string;
  readonly backupDir?: string;
  readonly retainedCount?: number;
  readonly error?: string;
}

export interface ConsoleActiveState {
  readonly activeProfileId: string | null;
  readonly profileRevision: string;
  readonly maintenanceMode: boolean;
  readonly runtime?: RuntimeStatusSnapshot | null;
  readonly lastBackup?: BackupStatusSnapshot | null;
}

export interface PersistedConsoleState {
  readonly schemaVersion: 1;
  readonly activeProfileId: string | null;
  readonly revisionCounter: number;
  readonly maintenanceMode: boolean;
  readonly profiles: readonly ManagedProfile[];
  readonly lastMigrationVerification?: MigrationVerificationRecord;
  readonly auditLog?: readonly ConsoleAuditEntry[];
}

export interface ConsoleService {
  listProfiles(): Promise<readonly ManagedProfile[]>;
  saveProfile(profile: Omit<ManagedProfile, "verified">): Promise<ManagedProfile>;
  diagnoseProfile(
    profileId: string,
  ): Promise<{
    ok: boolean;
    profileId: string;
    description?: ProviderDescription | ConnectorDescription;
    error?: string;
  }>;
  activateProfile(
    profileId: string,
    confirmDatasetId: string,
  ): Promise<{ activeProfileId: string; profileRevision: string }>;
  initSchema?(
    profileId: string,
  ): Promise<{ ok: true; profileId: string; appId: string; dialect: string }>;
  getActiveState(): Promise<ConsoleActiveState>;
  setMaintenanceMode(enabled: boolean): Promise<ConsoleActiveState>;
  verifyBundle(
    bundleDir: string,
    expectedAppId?: string,
  ): Promise<{ ok: true; manifest: MigrationManifest }>;
  getLastMigrationVerification(): Promise<MigrationVerificationRecord | null>;
  getAuditLog?(): Promise<readonly ConsoleAuditEntry[]>;
}

export interface DefaultConsoleServiceOptions {
  readonly stateFilePath?: string;
  readonly diagnoseTimeoutMs?: number;
  readonly activateFn?: (
    profile: ManagedProfile,
    confirmDatasetId: string,
    nextRevision: string,
  ) => Promise<{ readonly description?: ProviderDescription } | void>;
  readonly initSchemaFn?: (profile: ManagedProfile) => Promise<{ readonly dialect: string }>;
  readonly onMaintenanceChange?: (enabled: boolean) => void;
  readonly getRuntimeStatus?: () => RuntimeStatusSnapshot | null;
  readonly getBackupStatus?: () => BackupStatusSnapshot | null;
}

const VALID_PROVIDERS = new Set(["sqlite", "postgres", "libsql", "d1", "http"]);

function sanitizeProfileInput(input: Omit<ManagedProfile, "verified">): Omit<ManagedProfile, "verified"> {
  if (!input.id || !input.appId || !input.datasetId) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "Profile requires id, appId, and datasetId",
    });
  }
  if (!VALID_PROVIDERS.has(input.provider)) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Unsupported provider "${String(input.provider)}"`,
    });
  }
  if (input.kind === "http" && input.provider !== "http") {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "HTTP connector profiles must use provider=\"http\"",
    });
  }
  if (input.kind === "sql" && input.provider === "http") {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "SQL profiles cannot use provider=\"http\"",
    });
  }

  const connection = assertSafeConnectionParams(
    input.connection as Readonly<Record<string, unknown>> | undefined,
  );
  const secretRefs = assertValidSecretRefs(
    input.secretRefs as Readonly<Record<string, unknown>> | undefined,
  );
  if (input.secretRef) {
    parseSecretRef(String(input.secretRef));
  }

  const hasSecretRef =
    Boolean(input.secretRef) || (secretRefs !== undefined && Object.keys(secretRefs).length > 0);

  // Explicitly pick only safe metadata fields so raw passwords/tokens/DSNs are never persisted
  return {
    id: String(input.id),
    appId: String(input.appId),
    kind: input.kind,
    provider: input.provider,
    ...(input.transport ? { transport: String(input.transport) } : {}),
    datasetId: String(input.datasetId),
    ...(connection && Object.keys(connection).length > 0 ? { connection } : {}),
    ...(input.secretRef ? { secretRef: String(input.secretRef) } : {}),
    ...(secretRefs && Object.keys(secretRefs).length > 0 ? { secretRefs } : {}),
    secretConfigured: Boolean(input.secretConfigured || hasSecretRef),
    ...(input.description ? { description: input.description } : {}),
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new NiceProError({
              code: "TIMEOUT",
              message: `${label} timed out after ${timeoutMs}ms`,
              retryable: false,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const MAX_AUDIT_ENTRIES = 200;

/**
 * ConsoleService supporting both in-memory (when stateFilePath is omitted) and
 * atomic JSON file persistence (when stateFilePath is provided).
 * Enforces explicit separation of save -> diagnose -> verify -> activate
 * (never auto-migrates, never auto-fails over, never stores raw secrets).
 */
export class DefaultConsoleService implements ConsoleService {
  private readonly profiles = new Map<string, ManagedProfile>();
  private activeProfileId: string | null = null;
  private revisionCounter = 1;
  private maintenanceMode = false;
  private lastMigrationVerification: MigrationVerificationRecord | undefined;
  private auditLog: ConsoleAuditEntry[] = [];
  private readonly stateFilePath?: string;
  private readonly diagnoseTimeoutMs: number;
  private readonly activateFn?: DefaultConsoleServiceOptions["activateFn"];
  private readonly initSchemaFn?: DefaultConsoleServiceOptions["initSchemaFn"];
  private readonly onMaintenanceChange?: DefaultConsoleServiceOptions["onMaintenanceChange"];
  private readonly getRuntimeStatus?: DefaultConsoleServiceOptions["getRuntimeStatus"];
  private readonly getBackupStatus?: DefaultConsoleServiceOptions["getBackupStatus"];

  constructor(
    private readonly diagnoseFn: (
      profile: ManagedProfile,
    ) => Promise<ProviderDescription | ConnectorDescription>,
    options?: DefaultConsoleServiceOptions,
  ) {
    this.diagnoseTimeoutMs = options?.diagnoseTimeoutMs ?? 10_000;
    this.activateFn = options?.activateFn;
    this.initSchemaFn = options?.initSchemaFn;
    this.onMaintenanceChange = options?.onMaintenanceChange;
    this.getRuntimeStatus = options?.getRuntimeStatus;
    this.getBackupStatus = options?.getBackupStatus;
    if (options?.stateFilePath) {
      this.stateFilePath = options.stateFilePath;
      this.loadFromDisk();
    }
  }

  private recordAudit(entry: Omit<ConsoleAuditEntry, "timestamp">): void {
    const clean: ConsoleAuditEntry = {
      timestamp: new Date().toISOString(),
      action: entry.action,
      ...(entry.profileId ? { profileId: entry.profileId } : {}),
      ...(entry.datasetId ? { datasetId: entry.datasetId } : {}),
      outcome: entry.outcome,
      ...(entry.profileRevision ? { profileRevision: entry.profileRevision } : {}),
      ...(entry.detail ? { detail: redactString(entry.detail) } : {}),
    };
    this.auditLog.push(clean);
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog = this.auditLog.slice(-MAX_AUDIT_ENTRIES);
    }
  }

  private loadFromDisk(): void {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) {
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.stateFilePath, "utf8")) as PersistedConsoleState;
    if (raw.schemaVersion !== 1) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Unsupported console state schemaVersion "${String((raw as { schemaVersion?: unknown }).schemaVersion)}"`,
      });
    }
    this.profiles.clear();
    for (const p of raw.profiles ?? []) {
      this.profiles.set(p.id, p);
    }
    this.activeProfileId = raw.activeProfileId ?? null;
    this.revisionCounter = typeof raw.revisionCounter === "number" ? raw.revisionCounter : 1;
    this.maintenanceMode = Boolean(raw.maintenanceMode);
    this.lastMigrationVerification = raw.lastMigrationVerification;
    this.auditLog = Array.isArray(raw.auditLog) ? [...raw.auditLog] : [];
  }

  private persistToDisk(): void {
    if (!this.stateFilePath) return;
    const state: PersistedConsoleState = {
      schemaVersion: 1,
      activeProfileId: this.activeProfileId,
      revisionCounter: this.revisionCounter,
      maintenanceMode: this.maintenanceMode,
      profiles: [...this.profiles.values()],
      ...(this.lastMigrationVerification
        ? { lastMigrationVerification: this.lastMigrationVerification }
        : {}),
      ...(this.auditLog.length > 0 ? { auditLog: this.auditLog } : {}),
    };
    writeJsonAtomic(this.stateFilePath, state);
  }

  public async listProfiles(): Promise<readonly ManagedProfile[]> {
    return [...this.profiles.values()];
  }

  public async saveProfile(profile: Omit<ManagedProfile, "verified">): Promise<ManagedProfile> {
    const clean = sanitizeProfileInput(profile);
    const saved: ManagedProfile = { ...clean, verified: false };
    this.profiles.set(saved.id, saved);
    this.recordAudit({
      action: "save_profile",
      profileId: saved.id,
      datasetId: saved.datasetId,
      outcome: "success",
      detail: `provider=${saved.provider}`,
    });
    this.persistToDisk();
    return saved;
  }

  public async diagnoseProfile(profileId: string) {
    const prof = this.profiles.get(profileId);
    if (!prof) {
      throw new NiceProError({ code: "NOT_FOUND", message: `Profile "${profileId}" not found` });
    }
    try {
      const description = await runWithTimeout(
        this.diagnoseFn(prof),
        this.diagnoseTimeoutMs,
        `Profile "${profileId}" diagnosis`,
      );
      this.profiles.set(profileId, { ...prof, verified: true, description });
      this.recordAudit({
        action: "diagnose",
        profileId,
        datasetId: prof.datasetId,
        outcome: "success",
        detail: description.kind === "sql" ? `provider=${description.provider}` : `connector=${description.connectorId}`,
      });
      this.persistToDisk();
      return { ok: true, profileId, description };
    } catch (err) {
      const safeMsg = redactString(err instanceof Error ? err.message : String(err));
      this.recordAudit({
        action: "diagnose",
        profileId,
        datasetId: prof.datasetId,
        outcome: "failed",
        detail: safeMsg,
      });
      this.persistToDisk();
      return {
        ok: false,
        profileId,
        error: safeMsg,
      };
    }
  }

  public async activateProfile(profileId: string, confirmDatasetId: string) {
    const prof = this.profiles.get(profileId);
    if (!prof) {
      throw new NiceProError({ code: "NOT_FOUND", message: `Profile "${profileId}" not found` });
    }
    if (!prof.verified) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Profile "${profileId}" must pass diagnosis/verification before activation`,
      });
    }
    if (prof.datasetId !== confirmDatasetId) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Dataset confirmation mismatch: expected "${prof.datasetId}", got "${confirmDatasetId}"`,
      });
    }

    const nextRevision = `rev-${this.revisionCounter + 1}`;
    if (this.activateFn) {
      try {
        const res = await this.activateFn(prof, confirmDatasetId, nextRevision);
        if (res && res.description) {
          this.profiles.set(profileId, { ...prof, description: res.description });
        }
      } catch (err) {
        const safeMsg = redactString(err instanceof Error ? err.message : String(err));
        this.recordAudit({
          action: "activate",
          profileId,
          datasetId: confirmDatasetId,
          outcome: "rolled_back",
          detail: safeMsg,
        });
        this.persistToDisk();
        throw err;
      }
    }

    this.activeProfileId = profileId;
    this.revisionCounter++;
    this.recordAudit({
      action: "activate",
      profileId,
      datasetId: confirmDatasetId,
      outcome: "success",
      profileRevision: `rev-${this.revisionCounter}`,
    });
    this.persistToDisk();
    return { activeProfileId: profileId, profileRevision: `rev-${this.revisionCounter}` };
  }

  public async initSchema(
    profileId: string,
  ): Promise<{ ok: true; profileId: string; appId: string; dialect: string }> {
    const prof = this.profiles.get(profileId);
    if (!prof) {
      throw new NiceProError({ code: "NOT_FOUND", message: `Profile "${profileId}" not found` });
    }
    if (prof.kind !== "sql") {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Profile "${profileId}" is not a SQL profile; schema initialization only applies to SQL databases`,
      });
    }
    if (!this.initSchemaFn) {
      throw new NiceProError({
        code: "UNSUPPORTED_CAPABILITY",
        message: "Schema initialization hook is not configured on this Console instance; run `nicepro db init` via CLI",
      });
    }
    try {
      const res = await this.initSchemaFn(prof);
      this.recordAudit({
        action: "init_schema",
        profileId,
        datasetId: prof.datasetId,
        outcome: "success",
        detail: `dialect=${res.dialect}`,
      });
      this.persistToDisk();
      return { ok: true, profileId, appId: prof.appId, dialect: res.dialect };
    } catch (err) {
      const safeMsg = redactString(err instanceof Error ? err.message : String(err));
      this.recordAudit({
        action: "init_schema",
        profileId,
        datasetId: prof.datasetId,
        outcome: "failed",
        detail: safeMsg,
      });
      this.persistToDisk();
      throw err;
    }
  }

  public async getActiveState(): Promise<ConsoleActiveState> {
    const runtime = this.getRuntimeStatus ? this.getRuntimeStatus() : undefined;
    const lastBackup = this.getBackupStatus ? this.getBackupStatus() : undefined;
    return {
      activeProfileId: runtime?.profileId ?? this.activeProfileId,
      profileRevision: runtime?.profileRevision ?? `rev-${this.revisionCounter}`,
      maintenanceMode: runtime?.maintenanceMode ?? this.maintenanceMode,
      ...(runtime !== undefined ? { runtime } : {}),
      ...(lastBackup !== undefined ? { lastBackup } : {}),
    };
  }

  public async setMaintenanceMode(enabled: boolean): Promise<ConsoleActiveState> {
    this.maintenanceMode = Boolean(enabled);
    if (this.onMaintenanceChange) {
      this.onMaintenanceChange(this.maintenanceMode);
    }
    this.recordAudit({
      action: "maintenance",
      outcome: "success",
      detail: `maintenanceMode=${this.maintenanceMode}`,
    });
    this.persistToDisk();
    return this.getActiveState();
  }

  public async verifyBundle(
    bundleDir: string,
    expectedAppId?: string,
  ): Promise<{ ok: true; manifest: MigrationManifest }> {
    try {
      const res = verifyMigrationBundle({
        bundleDir,
        ...(expectedAppId ? { expectedAppId } : {}),
      });
      this.lastMigrationVerification = {
        bundleDir,
        verifiedAt: new Date().toISOString(),
        ok: true,
        exportId: res.manifest.exportId,
        appId: res.manifest.appId,
        canonicalDigest: res.manifest.canonicalDigest,
      };
      this.recordAudit({
        action: "verify_bundle",
        outcome: "success",
        detail: `exportId=${res.manifest.exportId}`,
      });
      this.persistToDisk();
      return res;
    } catch (err) {
      const safeMsg = redactString(err instanceof Error ? err.message : String(err));
      this.lastMigrationVerification = {
        bundleDir,
        verifiedAt: new Date().toISOString(),
        ok: false,
        error: safeMsg,
      };
      this.recordAudit({
        action: "verify_bundle",
        outcome: "failed",
        detail: safeMsg,
      });
      this.persistToDisk();
      throw err;
    }
  }

  public async getLastMigrationVerification(): Promise<MigrationVerificationRecord | null> {
    return this.lastMigrationVerification ?? null;
  }

  public async getAuditLog(): Promise<readonly ConsoleAuditEntry[]> {
    return [...this.auditLog];
  }
}

export class FileBackedConsoleService extends DefaultConsoleService {
  constructor(
    stateFilePath: string,
    diagnoseFn: (profile: ManagedProfile) => Promise<ProviderDescription | ConnectorDescription>,
    options?: Omit<DefaultConsoleServiceOptions, "stateFilePath">,
  ) {
    super(diagnoseFn, { ...options, stateFilePath });
  }
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    if (ch === '"') return "&quot;";
    return "&#39;";
  });
}

function renderConsoleHtml(defaultAppId = "hamsternest"): string {
  const safeDefaultAppId = escapeHtmlAttr(defaultAppId);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>nicePro · 通用数据底座控制台</title>
  <style>
    :root {
      --bg:#f8fafc; --surface:#ffffff; --border:#e2e8f0; --text:#0f172a; --muted:#64748b;
      --accent:#2563eb; --accent-soft:#eff6ff; --ok:#16a34a; --ok-soft:#f0fdf4;
      --warn:#d97706; --warn-soft:#fffbeb; --err:#dc2626; --err-soft:#fef2f2;
      --radius:14px; --shadow:0 1px 3px rgba(15,23,42,.06), 0 4px 16px rgba(15,23,42,.04);
    }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--text); line-height:1.55; }
    .wrap { max-width:1040px; margin:0 auto; padding:28px 20px 64px; }
    header { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:16px; margin-bottom:22px; }
    .brand h1 { margin:0; font-size:22px; letter-spacing:-.02em; display:flex; align-items:center; gap:10px; }
    .brand p { margin:4px 0 0; font-size:14px; color:var(--muted); }
    .pill { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:600; }
    .pill.ok { background:var(--ok-soft); color:var(--ok); }
    .pill.warn { background:var(--warn-soft); color:var(--warn); }
    .pill.neutral { background:#f1f5f9; color:var(--muted); }
    .auth-bar { display:flex; align-items:center; gap:8px; background:var(--surface); border:1px solid var(--border); padding:6px 10px; border-radius:10px; box-shadow:var(--shadow); }
    .auth-bar input { border:none; outline:none; background:transparent; font-size:13px; width:190px; color:var(--text); }
    button { background:var(--accent); color:#fff; border:none; border-radius:8px; padding:8px 14px; font-size:13px; font-weight:600; cursor:pointer; transition:opacity .15s; }
    button:hover { opacity:.9; }
    button.ghost { background:#f1f5f9; color:var(--text); }
    button.ok-btn { background:var(--ok); }
    button.sm { padding:6px 10px; font-size:12px; }

    /* Visual Architecture Map */
    .arch-card { background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:20px; box-shadow:var(--shadow); margin-bottom:22px; }
    .arch-title { display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; }
    .arch-title h2 { margin:0; font-size:15px; color:var(--muted); font-weight:600; }
    .arch-flow { display:grid; grid-template-columns:1fr auto 1fr auto 1fr; gap:12px; align-items:center; }
    .node { border:1px solid var(--border); border-radius:12px; padding:14px 16px; background:#f8fafc; }
    .node.active { border-color:var(--ok); background:var(--ok-soft); }
    .node.core { border-color:#bfdbfe; background:var(--accent-soft); }
    .node-k { font-size:11px; font-weight:700; text-transform:uppercase; color:var(--muted); letter-spacing:.04em; }
    .node-v { font-size:16px; font-weight:700; margin:4px 0; }
    .node-d { font-size:12px; color:var(--muted); }
    .arrow { font-size:20px; color:#94a3b8; text-align:center; user-select:none; }
    @media (max-width:760px) { .arch-flow { grid-template-columns:1fr; } .arrow { transform:rotate(90deg); } }

    /* Tabs */
    .tabs { display:flex; gap:8px; margin-bottom:18px; border-bottom:1px solid var(--border); padding-bottom:10px; }
    .tab { background:transparent; color:var(--muted); border-radius:8px; padding:8px 16px; font-weight:600; }
    .tab.active { background:var(--accent-soft); color:var(--accent); }
    .panel { display:none; }
    .panel.active { display:block; }

    .card { background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); padding:20px; box-shadow:var(--shadow); margin-bottom:18px; }
    .card h3 { margin:0 0 6px; font-size:16px; }
    .sub { margin:0 0 16px; font-size:13px; color:var(--muted); }

    /* 5 Provider Preset Cards */
    .preset-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:12px; margin-bottom:18px; }
    .preset { border:2px solid var(--border); border-radius:12px; padding:14px; cursor:pointer; background:var(--surface); transition:border-color .15s, background .15s; }
    .preset:hover { border-color:#93c5fd; }
    .preset.selected { border-color:var(--accent); background:var(--accent-soft); }
    .preset .tag { font-size:11px; font-weight:700; color:var(--accent); }
    .preset .name { font-size:15px; font-weight:700; margin:4px 0; }
    .preset .desc { font-size:12px; color:var(--muted); }

    .form-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; margin-bottom:14px; }
    label { display:flex; flex-direction:column; gap:5px; font-size:13px; font-weight:600; color:#334155; }
    label span { font-weight:400; font-size:11px; color:var(--muted); }
    input[type=text], input[type=password], select { border:1px solid var(--border); border-radius:8px; padding:9px 11px; font-size:13px; background:#fff; color:var(--text); }
    details { margin:12px 0; border:1px dashed var(--border); border-radius:10px; padding:10px 14px; background:#f8fafc; }
    summary { cursor:pointer; font-size:13px; font-weight:600; color:var(--muted); }

    /* Capability Chips */
    .caps { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
    .cap { padding:5px 10px; border-radius:8px; font-size:12px; font-weight:600; }
    .cap.yes { background:var(--ok-soft); color:var(--ok); }
    .cap.no { background:var(--err-soft); color:var(--err); }
    .cap.unk { background:var(--warn-soft); color:var(--warn); }

    /* Profiles List */
    .prof-list { display:grid; gap:10px; }
    .prof-item { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:12px; border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
    .prof-item.is-active { border-color:var(--ok); background:var(--ok-soft); }

    /* Migration 3-step */
    .steps { display:grid; gap:14px; }
    .step { border:1px solid var(--border); border-radius:12px; padding:16px; }
    .step-num { display:inline-flex; width:24px; height:24px; border-radius:50%; background:var(--accent); color:#fff; align-items:center; justify-content:center; font-size:12px; font-weight:700; margin-right:8px; }

    .toast { display:none; padding:10px 14px; border-radius:10px; font-size:13px; font-weight:600; margin-bottom:14px; }
    .toast.show { display:block; }
    .toast.ok { background:var(--ok-soft); color:var(--ok); border:1px solid #bbf7d0; }
    .toast.err { background:var(--err-soft); color:var(--err); border:1px solid #fecaca; }
    pre { background:#0f172a; color:#e2e8f0; border-radius:8px; padding:12px; overflow:auto; font-size:12px; max-height:260px; }
  </style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <h1>nicePro 通用数据底座 <span id="conn-pill" class="pill neutral">等待连接</span></h1>
      <p>你的软件只管写业务，数据存本机 SQLite、PostgreSQL、libSQL、Cloudflare D1 还是接老 API，全在这里可视化切换。</p>
    </div>
    <div class="auth-bar">
      <input id="admin-token" type="password" placeholder="粘贴终端里的管理令牌..." autocomplete="off">
      <button id="btn-refresh" type="button">连接 / 刷新</button>
    </div>
  </header>

  <div id="toast" class="toast"></div>

  <!-- 一图看懂当前架构与实时状态 -->
  <div class="arch-card">
    <div class="arch-title">
      <h2>实时运行架构（你现在看到的系统是如何工作的）</h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span id="backup-banner" class="pill neutral">定时备份: 未配置</span>
        <span id="active-banner" class="pill neutral">尚未连接后端</span>
      </div>
    </div>
    <div class="arch-flow">
      <div class="node">
        <div class="node-k">1. 你的前端 / 插件 / AI</div>
        <div class="node-v" id="arch-app">任意业务应用</div>
        <div class="node-d">浏览器扩展、网页、桌面端或脚本，统一调用稳定的 <code>/api/*</code>，无需认识数据库类型</div>
      </div>
      <div class="arrow">➜</div>
      <div class="node core">
        <div class="node-k">2. nicePro 统一底座</div>
        <div class="node-v" id="arch-mode">正常运行中</div>
        <div class="node-d">统一托管：令牌鉴权 · 并发防覆盖 · 附件存储 · 事件队列 · 跨库指纹校验</div>
      </div>
      <div class="arrow">➜</div>
      <div class="node" id="arch-db-node">
        <div class="node-k">3. 当前激活的数据源</div>
        <div class="node-v" id="arch-db-name">未选择数据源</div>
        <div class="node-d" id="arch-db-desc">请先点「连接 / 刷新」，或在下方选择一个数据库</div>
      </div>
    </div>
  </div>

  <!-- 简洁 3 Tab 导航 -->
  <nav class="tabs">
    <button class="tab active" data-tab="overview" type="button">① 当前状态与体检</button>
    <button class="tab" data-tab="profiles" type="button">② 选择 / 切换数据源</button>
    <button class="tab" data-tab="migration" type="button">③ 安全搬家（跨库迁移）</button>
  </nav>

  <!-- TAB 1: 总览与通俗能力展示 -->
  <div id="tab-overview" class="panel active">
    <div class="card">
      <h3>当前后端支持哪些能力？</h3>
      <p class="sub">nicePro 会向真实数据库发探测请求，不伪造不支持的功能（例如 Cloudflare D1 不支持长交互事务会明确标红）。</p>
      <div id="cap-chips" class="caps"><span class="cap unk">请先在右上角粘贴令牌并点击「连接 / 刷新」</span></div>
      <details style="margin-top:16px">
        <summary>查看原始技术诊断 JSON（给开发者看）</summary>
        <pre id="diagnose-output">点击任意数据源的「体检」后在此显示详细输出。</pre>
      </details>
    </div>
  </div>

  <!-- TAB 2: 5张卡片选数据源 -->
  <div id="tab-profiles" class="panel">
    <div class="card">
      <h3>新增一个数据源（点卡片自动填默认值）</h3>
      <p class="sub">保存档案<strong>不会</strong>立刻切换线上数据，也不自动删旧库。必须先「体检」通过，再手动确认启用。</p>

      <div class="preset-grid" id="preset-grid">
        <div class="preset selected" data-kind="sql" data-provider="sqlite" data-transport="file" data-id="sqlite-local" data-ds="local-sqlite-1">
          <div class="tag">SQL 数据库</div>
          <div class="name">SQLite 本机文件</div>
          <div class="desc">零配置、适合个人电脑或 NAS 单机部署</div>
        </div>
        <div class="preset" data-kind="sql" data-provider="postgres" data-transport="tcp" data-id="pg-main" data-ds="pg-prod-1">
          <div class="tag">SQL 数据库</div>
          <div class="name">PostgreSQL</div>
          <div class="desc">自托管高性能，完整支持复杂事务与 JSONB</div>
        </div>
        <div class="preset" data-kind="sql" data-provider="libsql" data-transport="http-remote" data-id="libsql-remote" data-ds="libsql-prod-1">
          <div class="tag">SQL 数据库</div>
          <div class="name">远程 libSQL</div>
          <div class="desc">Turso / sqld 远程服务，低延迟边缘访问</div>
        </div>
        <div class="preset" data-kind="sql" data-provider="d1" data-transport="d1-binding" data-id="cf-d1" data-ds="cf-d1-prod-1">
          <div class="tag">SQL 数据库</div>
          <div class="name">Cloudflare D1</div>
          <div class="desc">免运维云端 Workers 原生库，免费额度大</div>
        </div>
        <div class="preset" data-kind="http" data-provider="http" data-transport="http-api" data-id="legacy-api" data-ds="legacy-http-1">
          <div class="tag">已有服务兼容</div>
          <div class="name">已有 HTTP API</div>
          <div class="desc">过渡期直连老系统接口，不冒充 SQL 数据库</div>
        </div>
      </div>

      <form id="profile-form">
        <div class="form-grid">
          <label>给这个数据源起个名字 <span>如 sqlite-local / cf-d1</span>
            <input type="text" name="id" id="f-id" required value="sqlite-local">
          </label>
          <label>数据集确认名 <span>切换启用时需要再输一遍防手滑</span>
            <input type="text" name="datasetId" id="f-ds" required value="local-sqlite-1">
          </label>
        </div>

        <details>
          <summary>高级技术参数（已按所选卡片自动填好，一般不用改）</summary>
          <div class="form-grid" style="margin-top:12px">
            <label>应用 ID<input type="text" name="appId" id="f-app" required value="${safeDefaultAppId}"></label>
            <label>接入类型
              <select name="kind" id="f-kind">
                <option value="sql">SQL Provider</option>
                <option value="http">HTTP API Connector</option>
              </select>
            </label>
            <label>驱动类型
              <select name="provider" id="f-provider">
                <option value="sqlite">sqlite</option>
                <option value="postgres">postgres</option>
                <option value="libsql">libsql</option>
                <option value="d1">d1</option>
                <option value="http">http</option>
              </select>
            </label>
            <label>传输模式
              <select name="transport" id="f-transport">
                <option value="file">sqlite-file</option>
                <option value="tcp">postgres-tcp</option>
                <option value="http-remote">libsql-remote</option>
                <option value="d1-binding">d1-binding</option>
                <option value="d1-rest">d1-rest</option>
                <option value="http-api">http-api</option>
              </select>
            </label>
            <label>非密连接参数：SQLite 文件路径 <span>仅 sqlite 填</span>
              <input type="text" name="connFilePath" id="f-conn-file" placeholder="./data/app.sqlite">
            </label>
            <label>非密连接参数：远程 URL <span>libsql / http 填，不含密码</span>
              <input type="text" name="connUrl" id="f-conn-url" placeholder="http://127.0.0.1:18080">
            </label>
            <label>非密连接参数：D1 Account ID <span>仅 d1-rest 填</span>
              <input type="text" name="connAccountId" id="f-conn-account" placeholder="cloudflare-account-id">
            </label>
            <label>非密连接参数：D1 Database ID <span>仅 d1-rest 填</span>
              <input type="text" name="connDatabaseId" id="f-conn-dbid" placeholder="cloudflare-d1-id">
            </label>
            <label>密钥引用名（SecretRef，不填明文密码）
              <input type="text" name="secretRef" id="f-secret" placeholder="env:NICEPRO_PG_DSN">
            </label>
          </div>
        </details>

        <button type="submit">保存数据源档案</button>
      </form>
    </div>

    <div class="card">
      <h3>已保存的数据源</h3>
      <p class="sub">先点「体检」确认连通，再点「一键填到切换区」或直接去步骤 ③ 启用。</p>
      <div id="profiles-list" class="prof-list"><div class="sub">暂无数据，请先连接后端。</div></div>
    </div>
  </div>

  <!-- TAB 3: 安全搬家 3 步向导 -->
  <div id="tab-migration" class="panel">
    <div class="card">
      <h3>三步完成安全搬家（绝不自动删旧库）</h3>
      <p class="sub">把数据从一种数据库搬到另一种数据库时，按下面 3 步操作，确保 0 丢失、可回退。</p>
      <div class="steps">
        <div class="step">
          <div style="margin-bottom:10px"><span class="step-num">1</span><strong>开启维护只读保护</strong>（搬家期间暂停写入，防止漏数据）</div>
          <div style="display:flex;gap:10px;flex-wrap:wrap">
            <button id="btn-maint-on" type="button" class="ghost">开启维护只读模式</button>
            <button id="btn-maint-off" type="button" class="ghost">恢复正常写入</button>
          </div>
        </div>

        <div class="step">
          <div style="margin-bottom:10px"><span class="step-num">2</span><strong>核对迁移包数据指纹</strong>（验证每一条记录和附件 SHA-256 没损坏）</div>
          <form id="verify-form" class="form-grid" style="align-items:end;margin-bottom:8px">
            <label>迁移包目录路径<input type="text" name="bundleDir" required placeholder="例如 ./tmp/hamsternest-rehearsal-bundle"></label>
            <label>期望应用 ID（可选）<input type="text" name="expectedAppId" placeholder="hamsternest"></label>
            <button type="submit">立即核对指纹</button>
          </form>
          <div id="mig-summary" class="sub" style="margin:6px 0 0">尚未核对迁移包。</div>
          <details>
            <summary>查看迁移校验详情 JSON</summary>
            <pre id="migration-output">尚未校验。</pre>
          </details>
        </div>

        <div class="step">
          <div style="margin-bottom:10px"><span class="step-num">3</span><strong>确认切换到新数据源</strong>（需先在 ② 中通过「体检」）</div>
          <form id="activate-form" class="form-grid" style="align-items:end;margin-bottom:0">
            <label>要启用的数据源名<input type="text" name="profileId" id="act-id" required placeholder="例如 sqlite-local"></label>
            <label>再输一遍数据集确认名（防误操作）<input type="text" name="confirmDatasetId" id="act-ds" required placeholder="例如 local-sqlite-1"></label>
            <button type="submit" class="ok-btn">确认启用该数据源</button>
          </form>
        </div>
      </div>
    </div>
  </div>
</div>

<script>
const $ = (id) => document.getElementById(id);
const PROVIDER_LABELS = {
  sqlite: 'SQLite 本机文件',
  postgres: 'PostgreSQL 数据库',
  libsql: '远程 libSQL (sqld)',
  d1: 'Cloudflare D1 云端库',
  http: '已有 HTTP API 服务',
};
const CAP_LABELS = {
  atomicBatch: '原子批量写入',
  compareAndSwap: '并发防覆盖 (CAS)',
  jsonRead: 'JSON 字段查询',
  softDelete: '软删除与恢复',
  cursorPagination: '稳定游标分页',
  interactiveTransactions: '交互式长事务',
  snapshotExport: '全库快照导出',
};

function notify(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show ' + (isErr ? 'err' : 'ok');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 4500);
}

function headers() {
  const t = $('admin-token').value.trim();
  const h = { 'Content-Type': 'application/json' };
  if (t) h['Authorization'] = t.startsWith('Bearer ') ? t : 'Bearer ' + t;
  return h;
}

// Tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $('tab-' + btn.dataset.tab).classList.add('active');
  });
});

// Preset cards
document.querySelectorAll('.preset').forEach((card) => {
  card.addEventListener('click', () => {
    document.querySelectorAll('.preset').forEach((c) => c.classList.remove('selected'));
    card.classList.add('selected');
    $('f-kind').value = card.dataset.kind;
    $('f-provider').value = card.dataset.provider;
    $('f-transport').value = card.dataset.transport;
    $('f-id').value = card.dataset.id;
    $('f-ds').value = card.dataset.ds;
  });
});

function renderCaps(desc) {
  const box = $('cap-chips');
  if (!desc || !desc.capabilities) {
    box.innerHTML = '<span class="cap unk">尚未体检，点击「② 选择/切换数据源」中的「体检」即可检测</span>';
    return;
  }
  box.innerHTML = '';
  for (const [k, v] of Object.entries(desc.capabilities)) {
    const label = CAP_LABELS[k] || k;
    const span = document.createElement('span');
    if (v === 'supported') {
      span.className = 'cap yes';
      span.textContent = '✓ ' + label;
    } else if (v === 'unsupported') {
      span.className = 'cap no';
      span.textContent = '✗ ' + label + '（驱动原生不支持）';
    } else {
      span.className = 'cap unk';
      span.textContent = '? ' + label + '（未验证）';
    }
    box.appendChild(span);
  }
}

async function refresh() {
  try {
    const res = await fetch('/admin/profiles', { headers: headers() });
    const data = await res.json();
    if (!res.ok) {
      $('conn-pill').className = 'pill warn';
      $('conn-pill').textContent = '令牌无效或未填';
      notify(data.error || '请粘贴正确的管理员令牌', true);
      return;
    }
    $('conn-pill').className = 'pill ok';
    $('conn-pill').textContent = '已连接';

    const active = data.active;
    const runtime = active.runtime || null;
    const profiles = data.profiles || [];
    const effectiveActiveId = (runtime && runtime.profileId) || active.activeProfileId;
    const activeProf = profiles.find((p) => p.id === effectiveActiveId) || null;

    $('active-banner').className = 'pill ' + (active.maintenanceMode ? 'warn' : 'ok');
    $('active-banner').textContent = (active.maintenanceMode ? '维护只读模式' : '正常运行') + ' · 版本 ' + active.profileRevision;
    if (active.lastBackup) {
      $('backup-banner').className = 'pill ' + (active.lastBackup.ok ? 'ok' : 'warn');
      $('backup-banner').textContent = active.lastBackup.ok
        ? '最近备份: ' + active.lastBackup.timestamp.slice(0, 19).replace('T', ' ') + ' (成功)'
        : '最近备份失败: ' + (active.lastBackup.error || '未知错误');
    } else {
      $('backup-banner').className = 'pill neutral';
      $('backup-banner').textContent = '定时备份: 暂无记录';
    }
    $('arch-mode').textContent = active.maintenanceMode ? '维护只读中（禁止写入）' : '正常运行中';

    if (runtime && runtime.appId) {
      $('f-app').value = runtime.appId;
    }

    if (runtime && runtime.active) {
      $('arch-app').textContent = runtime.appId || (activeProf ? activeProf.appId : 'nicePro');
      $('arch-db-node').className = 'node active';
      $('arch-db-name').textContent = (PROVIDER_LABELS[runtime.provider] || runtime.provider) + ' (' + runtime.profileId + ')';
      $('arch-db-desc').textContent = '实时后端: ' + runtime.backendId + ' · 数据集: ' + runtime.datasetId + ' · 传输: ' + runtime.transport;
      if (runtime.description) renderCaps(runtime.description);
      else if (activeProf && activeProf.description) renderCaps(activeProf.description);
    } else if (activeProf) {
      $('arch-app').textContent = activeProf.appId;
      $('arch-db-node').className = 'node active';
      $('arch-db-name').textContent = (PROVIDER_LABELS[activeProf.provider] || activeProf.provider) + ' (' + activeProf.id + ')';
      $('arch-db-desc').textContent = '数据集: ' + activeProf.datasetId + (activeProf.verified ? ' · 已通过真实连通体检' : ' · 待体检');
      if (activeProf.description) renderCaps(activeProf.description);
    } else {
      $('arch-db-node').className = 'node';
      $('arch-db-name').textContent = '尚未启用数据源';
      $('arch-db-desc').textContent = '去「② 选择 / 切换数据源」保存并体检一个数据源后启用';
      const anyVerified = profiles.find((p) => p.description);
      if (anyVerified) renderCaps(anyVerified.description);
    }

    const list = $('profiles-list');
    if (profiles.length === 0) {
      list.innerHTML = '<div class="sub">还没有保存任何数据源，点上方卡片创建一个吧。</div>';
      return;
    }
    list.innerHTML = '';
    for (const p of profiles) {
      const isAct = p.id === effectiveActiveId;
      const el = document.createElement('div');
      el.className = 'prof-item' + (isAct ? ' is-active' : '');

      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = p.id;
      info.appendChild(strong);
      info.appendChild(document.createTextNode(' '));

      const provPill = document.createElement('span');
      provPill.className = 'pill neutral';
      provPill.textContent = PROVIDER_LABELS[p.provider] || p.provider;
      info.appendChild(provPill);
      info.appendChild(document.createTextNode(' '));

      const verPill = document.createElement('span');
      verPill.className = 'pill ' + (p.verified ? 'ok' : 'warn');
      verPill.textContent = p.verified ? '✓ 已体检' : '待体检';
      info.appendChild(verPill);

      if (isAct) {
        info.appendChild(document.createTextNode(' '));
        const actPill = document.createElement('span');
        actPill.className = 'pill ok';
        actPill.textContent = '★ 当前正在使用';
        info.appendChild(actPill);
      }

      const meta = document.createElement('div');
      meta.className = 'sub';
      meta.style.margin = '4px 0 0';
      meta.appendChild(document.createTextNode('应用: ' + p.appId + ' · 数据集确认名: '));
      const dsCode = document.createElement('code');
      dsCode.textContent = p.datasetId;
      meta.appendChild(dsCode);
      info.appendChild(meta);

      const actions = document.createElement('div');
      actions.style.display = 'flex';
      actions.style.gap = '8px';
      actions.style.flexWrap = 'wrap';

      const diagBtn = document.createElement('button');
      diagBtn.type = 'button';
      diagBtn.className = 'ghost sm';
      diagBtn.textContent = '体检连通性';
      diagBtn.addEventListener('click', async () => {
        const r = await fetch('/admin/profiles/' + encodeURIComponent(p.id) + '/diagnose', { method: 'POST', headers: headers() });
        const d = await r.json();
        $('diagnose-output').textContent = JSON.stringify(d, null, 2);
        if (d.ok) {
          renderCaps(d.description);
          notify('✓ 体检通过：' + p.id + ' 连通正常');
        } else {
          notify('✗ 体检失败：' + (d.error || '无法连接'), true);
        }
        await refresh();
      });
      actions.appendChild(diagBtn);

      if (p.kind === 'sql') {
        const initBtn = document.createElement('button');
        initBtn.type = 'button';
        initBtn.className = 'ghost sm';
        initBtn.textContent = '初始化表结构';
        initBtn.addEventListener('click', async () => {
          const r = await fetch('/admin/profiles/' + encodeURIComponent(p.id) + '/init-schema', { method: 'POST', headers: headers() });
          const d = await r.json();
          if (r.ok && d.ok) {
            notify('✓ 已初始化表结构：' + p.id + ' (' + d.dialect + ')');
          } else {
            notify('✗ 初始化表结构失败：' + (d.error || '未知错误'), true);
          }
          await refresh();
        });
        actions.appendChild(initBtn);
      }

      if (p.verified && !isAct) {
        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'ok-btn sm';
        pickBtn.textContent = '去启用';
        pickBtn.addEventListener('click', () => {
          $('act-id').value = p.id;
          $('act-ds').value = p.datasetId;
          document.querySelector('.tab[data-tab="migration"]').click();
          notify('已填入切换区，核对数据集名后点「确认启用该数据源」即可');
        });
        actions.appendChild(pickBtn);
      }

      el.appendChild(info);
      el.appendChild(actions);
      list.appendChild(el);
    }
  } catch (err) {
    notify('请求失败：' + err.message, true);
  }
}

$('btn-refresh').addEventListener('click', refresh);
$('btn-maint-on').addEventListener('click', async () => {
  const r = await fetch('/admin/maintenance', { method: 'POST', headers: headers(), body: JSON.stringify({ enabled: true }) });
  const d = await r.json();
  notify(r.ok ? '已开启维护只读模式' : (d.error || '操作失败'), !r.ok);
  await refresh();
});
$('btn-maint-off').addEventListener('click', async () => {
  const r = await fetch('/admin/maintenance', { method: 'POST', headers: headers(), body: JSON.stringify({ enabled: false }) });
  const d = await r.json();
  notify(r.ok ? '已恢复正常写入模式' : (d.error || '操作失败'), !r.ok);
  await refresh();
});

$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const provider = fd.get('provider');
  const connection = {};
  if (fd.get('connFilePath')) connection.filePath = String(fd.get('connFilePath')).trim();
  if (fd.get('connUrl')) connection[provider === 'http' ? 'baseUrl' : 'url'] = String(fd.get('connUrl')).trim();
  if (fd.get('connAccountId')) connection.accountId = String(fd.get('connAccountId')).trim();
  if (fd.get('connDatabaseId')) connection.databaseId = String(fd.get('connDatabaseId')).trim();
  const secretRef = fd.get('secretRef') ? String(fd.get('secretRef')).trim() : undefined;
  const secretRefs = {};
  if (secretRef) {
    if (provider === 'postgres') secretRefs.connectionString = secretRef;
    else if (provider === 'libsql') secretRefs.authToken = secretRef;
    else if (provider === 'd1') secretRefs.apiToken = secretRef;
    else if (provider === 'http') secretRefs.bearerToken = secretRef;
  }
  const payload = {
    id: fd.get('id'), appId: fd.get('appId'), kind: fd.get('kind'),
    provider, transport: fd.get('transport') || undefined,
    datasetId: fd.get('datasetId'),
    ...(Object.keys(connection).length > 0 ? { connection } : {}),
    ...(secretRef ? { secretRef } : {}),
    ...(Object.keys(secretRefs).length > 0 ? { secretRefs } : {}),
    secretConfigured: Boolean(secretRef)
  };
  const r = await fetch('/admin/profiles', { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
  const d = await r.json();
  notify(r.ok ? '✓ 已保存数据源「' + payload.id + '」，下一步请点「体检连通性」' : (d.error || '保存失败'), !r.ok);
  await refresh();
});

$('verify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const r = await fetch('/admin/migrations/verify', { method: 'POST', headers: headers(), body: JSON.stringify({ bundleDir: fd.get('bundleDir'), expectedAppId: fd.get('expectedAppId') || undefined }) });
  const d = await r.json();
  $('migration-output').textContent = JSON.stringify(d, null, 2);
  if (r.ok && d.manifest) {
    const total = Object.values(d.manifest.entityCounts || {}).reduce((a, b) => a + b, 0);
    $('mig-summary').textContent = '✓ 指纹校验通过：共 ' + total + ' 条记录，附件 ' + (d.manifest.files || []).length + ' 个，摘要 ' + String(d.manifest.canonicalDigest).slice(0, 16) + '...';
    notify('✓ 迁移包校验通过，数据完整无损坏');
  } else {
    $('mig-summary').textContent = '✗ 校验失败：' + (d.error || '数据包损坏或不匹配');
    notify('✗ 迁移包校验失败：' + (d.error || ''), true);
  }
});

$('activate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const r = await fetch('/admin/profiles/' + encodeURIComponent(fd.get('profileId')) + '/activate', { method: 'POST', headers: headers(), body: JSON.stringify({ confirmDatasetId: fd.get('confirmDatasetId') }) });
  const d = await r.json();
  notify(r.ok ? '✓ 已成功切换启用数据源：' + d.activeProfileId + ' (' + d.profileRevision + ')' : (d.error || '切换失败'), !r.ok);
  await refresh();
});

// 支持本地开发启动打印的一键直达链接 ?token=...（读入后立即从地址栏擦除）
const qs = new URLSearchParams(location.search);
if (qs.get('token')) {
  $('admin-token').value = qs.get('token');
  history.replaceState(null, '', location.pathname);
  refresh();
}
</script>
</body>
</html>`;
}

export function createConsoleApp(options: {
  readonly service: ConsoleService;
  readonly authVerifier: AuthVerifier;
  readonly defaultAppId?: string;
}): Hono {
  const { service, authVerifier, defaultAppId } = options;
  const app = new Hono();

  async function requireAdmin(req: Request): Promise<void> {
    const principal = await authVerifier.verify(req);
    if (!principal || !principal.scopes.includes("nicepro.admin")) {
      throw new NiceProError({
        code: "UNAUTHORIZED",
        message: "Admin scope (nicepro.admin) required for Console operations",
      });
    }
  }

  app.get("/console", (c) => c.html(renderConsoleHtml(defaultAppId)));

  app.get("/admin/profiles", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const profiles = await service.listProfiles();
      const active = await service.getActiveState();
      return c.json({ active, profiles: redactValue(profiles) });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Unauthorized" }, 401);
    }
  });

  app.post("/admin/profiles", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const body = (await c.req.json()) as Omit<ManagedProfile, "verified">;
      const saved = await service.saveProfile(body);
      return c.json({ profile: redactValue(saved) }, 201);
    } catch (err) {
      const status = err instanceof NiceProError && err.code === "UNAUTHORIZED" ? 401 : 400;
      return c.json({ error: err instanceof Error ? err.message : "Bad request" }, status);
    }
  });

  app.post("/admin/profiles/:id/diagnose", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const result = await service.diagnoseProfile(c.req.param("id"));
      return c.json(redactValue(result) as object, result.ok ? 200 : 503);
    } catch (err) {
      const status = err instanceof NiceProError && err.code === "UNAUTHORIZED" ? 401 : 404;
      return c.json({ error: err instanceof Error ? err.message : "Error" }, status);
    }
  });

  app.post("/admin/profiles/:id/init-schema", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      if (!service.initSchema) {
        return c.json(
          { error: "Schema initialization is not enabled on this Console instance; run `nicepro db init`" },
          501,
        );
      }
      const res = await service.initSchema(c.req.param("id"));
      return c.json(res, 200);
    } catch (err) {
      const status =
        err instanceof NiceProError
          ? err.code === "UNAUTHORIZED"
            ? 401
            : err.code === "NOT_FOUND"
              ? 404
              : err.code === "VALIDATION_ERROR" || err.code === "UNSUPPORTED_CAPABILITY"
                ? 400
                : 503
          : 500;
      return c.json({ error: redactString(err instanceof Error ? err.message : "Error") }, status);
    }
  });

  app.post("/admin/profiles/:id/activate", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const body = (await c.req.json()) as { confirmDatasetId?: string };
      const res = await service.activateProfile(c.req.param("id"), body.confirmDatasetId ?? "");
      return c.json(res, 200);
    } catch (err) {
      const status =
        err instanceof NiceProError
          ? err.code === "UNAUTHORIZED"
            ? 401
            : err.code === "CONFLICT"
              ? 409
              : err.code === "TIMEOUT" || err.code === "UNAVAILABLE"
                ? 503
                : err.code === "VALIDATION_ERROR" || err.code === "UNSUPPORTED_CAPABILITY"
                  ? 400
                  : 404
          : 500;
      return c.json({ error: redactString(err instanceof Error ? err.message : "Error") }, status);
    }
  });

  app.get("/admin/audit", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const entries = service.getAuditLog ? await service.getAuditLog() : [];
      return c.json({ entries: redactValue(entries) }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Unauthorized" }, 401);
    }
  });

  app.post("/admin/maintenance", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const body = (await c.req.json()) as { enabled?: boolean };
      const state = await service.setMaintenanceMode(Boolean(body.enabled));
      return c.json({ active: state }, 200);
    } catch (err) {
      const status = err instanceof NiceProError && err.code === "UNAUTHORIZED" ? 401 : 400;
      return c.json({ error: err instanceof Error ? err.message : "Bad request" }, status);
    }
  });

  app.post("/admin/migrations/verify", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const body = (await c.req.json()) as { bundleDir?: string; expectedAppId?: string };
      if (!body.bundleDir) {
        return c.json({ error: "bundleDir is required" }, 400);
      }
      const res = await service.verifyBundle(body.bundleDir, body.expectedAppId);
      return c.json(res, 200);
    } catch (err) {
      const status =
        err instanceof NiceProError
          ? err.code === "UNAUTHORIZED"
            ? 401
            : err.code === "CONFLICT"
              ? 409
              : 400
          : 500;
      return c.json({ error: err instanceof Error ? err.message : "Verification failed" }, status);
    }
  });

  app.get("/admin/migrations/status", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const lastVerification = await service.getLastMigrationVerification();
      return c.json({ lastVerification }, 200);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Unauthorized" }, 401);
    }
  });

  app.post("/admin/config/validate", async (c) => {
    try {
      await requireAdmin(c.req.raw);
      const body = (await c.req.json()) as { document: unknown; mode?: "runtime" | "draft" };
      const res = validateConfigDocument(body.document, { mode: body.mode ?? "runtime" });
      return c.json(res, res.valid ? 200 : 400);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Unauthorized" }, 401);
    }
  });

  return app;
}
