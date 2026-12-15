import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import {
  NiceProError,
  redactValue,
  type AuthVerifier,
  type ProviderDescription,
} from "@nicepro/core";
import { validateConfigDocument } from "@nicepro/config";
import { verifyMigrationBundle, type MigrationManifest } from "@nicepro/migration";

export interface ManagedProfile {
  readonly id: string;
  readonly appId: string;
  readonly kind: "sql" | "http";
  readonly provider: "sqlite" | "postgres" | "libsql" | "d1" | "http";
  readonly transport?: string;
  readonly datasetId: string;
  readonly secretRef?: string;
  readonly secretConfigured: boolean;
  readonly verified: boolean;
  readonly description?: ProviderDescription;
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

export interface ConsoleActiveState {
  readonly activeProfileId: string | null;
  readonly profileRevision: string;
  readonly maintenanceMode: boolean;
}

export interface PersistedConsoleState {
  readonly schemaVersion: 1;
  readonly activeProfileId: string | null;
  readonly revisionCounter: number;
  readonly maintenanceMode: boolean;
  readonly profiles: readonly ManagedProfile[];
  readonly lastMigrationVerification?: MigrationVerificationRecord;
}

export interface ConsoleService {
  listProfiles(): Promise<readonly ManagedProfile[]>;
  saveProfile(profile: Omit<ManagedProfile, "verified">): Promise<ManagedProfile>;
  diagnoseProfile(
    profileId: string,
  ): Promise<{ ok: boolean; profileId: string; description?: ProviderDescription; error?: string }>;
  activateProfile(
    profileId: string,
    confirmDatasetId: string,
  ): Promise<{ activeProfileId: string; profileRevision: string }>;
  getActiveState(): Promise<ConsoleActiveState>;
  setMaintenanceMode(enabled: boolean): Promise<ConsoleActiveState>;
  verifyBundle(
    bundleDir: string,
    expectedAppId?: string,
  ): Promise<{ ok: true; manifest: MigrationManifest }>;
  getLastMigrationVerification(): Promise<MigrationVerificationRecord | null>;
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
  // Explicitly pick only safe metadata fields so raw passwords/tokens/DSNs are never persisted
  return {
    id: String(input.id),
    appId: String(input.appId),
    kind: input.kind,
    provider: input.provider,
    ...(input.transport ? { transport: String(input.transport) } : {}),
    datasetId: String(input.datasetId),
    ...(input.secretRef ? { secretRef: String(input.secretRef) } : {}),
    secretConfigured: Boolean(input.secretConfigured),
    ...(input.description ? { description: input.description } : {}),
  };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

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
  private readonly stateFilePath?: string;

  constructor(
    private readonly diagnoseFn: (profile: ManagedProfile) => Promise<ProviderDescription>,
    options?: { readonly stateFilePath?: string },
  ) {
    if (options?.stateFilePath) {
      this.stateFilePath = options.stateFilePath;
      this.loadFromDisk();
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
    this.persistToDisk();
    return saved;
  }

  public async diagnoseProfile(profileId: string) {
    const prof = this.profiles.get(profileId);
    if (!prof) {
      throw new NiceProError({ code: "NOT_FOUND", message: `Profile "${profileId}" not found` });
    }
    try {
      const description = await this.diagnoseFn(prof);
      this.profiles.set(profileId, { ...prof, verified: true, description });
      this.persistToDisk();
      return { ok: true, profileId, description };
    } catch (err) {
      return {
        ok: false,
        profileId,
        error: err instanceof Error ? err.message : String(err),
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
    this.activeProfileId = profileId;
    this.revisionCounter++;
    this.persistToDisk();
    return { activeProfileId: profileId, profileRevision: `rev-${this.revisionCounter}` };
  }

  public async getActiveState(): Promise<ConsoleActiveState> {
    return {
      activeProfileId: this.activeProfileId,
      profileRevision: `rev-${this.revisionCounter}`,
      maintenanceMode: this.maintenanceMode,
    };
  }

  public async setMaintenanceMode(enabled: boolean): Promise<ConsoleActiveState> {
    this.maintenanceMode = Boolean(enabled);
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
      this.persistToDisk();
      return res;
    } catch (err) {
      this.lastMigrationVerification = {
        bundleDir,
        verifiedAt: new Date().toISOString(),
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      this.persistToDisk();
      throw err;
    }
  }

  public async getLastMigrationVerification(): Promise<MigrationVerificationRecord | null> {
    return this.lastMigrationVerification ?? null;
  }
}

export class FileBackedConsoleService extends DefaultConsoleService {
  constructor(
    stateFilePath: string,
    diagnoseFn: (profile: ManagedProfile) => Promise<ProviderDescription>,
  ) {
    super(diagnoseFn, { stateFilePath });
  }
}

function renderConsoleHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>nicePro Admin Console</title>
  <style>
    :root { --bg:#0f172a; --card:#1e293b; --border:#334155; --text:#e2e8f0; --muted:#94a3b8; --accent:#38bdf8; --ok:#22c55e; --err:#ef4444; }
    body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
    main { max-width:980px; margin:0 auto; padding:24px; display:grid; gap:20px; }
    section { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:18px; }
    h1,h2,h3 { margin:0 0 12px; }
    .row { display:flex; flex-wrap:wrap; gap:10px; align-items:end; margin-bottom:10px; }
    label { display:flex; flex-direction:column; font-size:13px; color:var(--muted); gap:4px; }
    input,select { background:#0f172a; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:7px 10px; min-width:160px; }
    button { background:var(--accent); color:#0f172a; border:none; border-radius:6px; padding:8px 14px; font-weight:600; cursor:pointer; }
    button.secondary { background:#334155; color:var(--text); }
    pre { background:#0b1220; border:1px solid var(--border); border-radius:6px; padding:10px; overflow:auto; font-size:12px; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th,td { border-bottom:1px solid var(--border); text-align:left; padding:8px; }
    .badge { padding:2px 8px; border-radius:999px; font-size:12px; }
    .ok { background:rgba(34,197,94,.2); color:var(--ok); }
    .warn { background:rgba(239,68,68,.2); color:var(--err); }
  </style>
</head>
<body>
<main>
  <header>
    <h1>nicePro Connection &amp; Migration Console</h1>
    <div class="row">
      <label>Admin Bearer Token（仅内存持有，不落盘）
        <input id="admin-token" type="password" placeholder="nicepro.admin token" autocomplete="off">
      </label>
      <button id="btn-refresh" type="button">刷新状态</button>
      <button id="btn-maint-on" type="button" class="secondary">开启维护只读模式</button>
      <button id="btn-maint-off" type="button" class="secondary">关闭维护模式</button>
    </div>
    <div id="active-banner" style="font-size:13px;color:var(--muted)">尚未加载状态</div>
  </header>

  <section id="profiles">
    <h2>1. 连接档案（四 SQL 数据库与独立 HTTP API 分开配置）</h2>
    <form id="profile-form">
      <div class="row">
        <label>档案 ID<input name="id" required placeholder="sqlite-main"></label>
        <label>应用 ID<input name="appId" required value="hamsternest"></label>
        <label>接入类型
          <select name="kind" id="kind-select">
            <option value="sql">SQL Provider（主数据库）</option>
            <option value="http">HTTP API Connector（已有业务服务）</option>
          </select>
        </label>
        <label>后端驱动
          <select name="provider" id="provider-select">
            <option value="sqlite">SQLite (better-sqlite3)</option>
            <option value="postgres">PostgreSQL (pg)</option>
            <option value="libsql">libSQL (remote sqld)</option>
            <option value="d1">Cloudflare D1</option>
            <option value="http">HTTP API Connector</option>
          </select>
        </label>
        <label>传输模式
          <select name="transport">
            <option value="">默认</option>
            <option value="file">sqlite-file</option>
            <option value="tcp">postgres-tcp</option>
            <option value="http-remote">libsql-remote</option>
            <option value="d1-binding">d1-binding (Workers)</option>
            <option value="d1-rest">d1-rest (Node)</option>
            <option value="http-api">http-api</option>
          </select>
        </label>
        <label>Dataset ID（激活二次确认标识）<input name="datasetId" required placeholder="ds-prod-1"></label>
        <label>SecretRef（仅引用名，不填明文密钥）<input name="secretRef" placeholder="env:NICEPRO_PG_DSN"></label>
      </div>
      <button type="submit">保存连接档案（不自动迁移/不自动激活）</button>
    </form>
    <h3>已保存档案</h3>
    <table>
      <thead><tr><th>ID</th><th>Kind/Provider</th><th>Dataset</th><th>诊断状态</th><th>操作</th></tr></thead>
      <tbody id="profiles-tbody"></tbody>
    </table>
  </section>

  <section id="mappings">
    <h2>2. 能力诊断输出</h2>
    <pre id="diagnose-output">点击档案行的「诊断」以调用真实后端 describe() 并展示能力矩阵。</pre>
  </section>

  <section id="migration">
    <h2>3. 迁移包校验与受控激活</h2>
    <form id="verify-form" class="row">
      <label>迁移包目录<input name="bundleDir" required placeholder="/path/to/bundle"></label>
      <label>期望 App ID（可选）<input name="expectedAppId" placeholder="hamsternest"></label>
      <button type="submit">校验迁移包（SHA-256 + canonicalDigest）</button>
    </form>
    <pre id="migration-output">尚未校验迁移包。</pre>
    <form id="activate-form" class="row">
      <label>目标档案 ID<input name="profileId" required placeholder="sqlite-main"></label>
      <label>确认 Dataset ID<input name="confirmDatasetId" required placeholder="ds-prod-1"></label>
      <button type="submit">确认激活（需先通过诊断）</button>
    </form>
    <pre id="console-log"></pre>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
function headers() {
  const t = $('admin-token').value.trim();
  const h = { 'Content-Type': 'application/json' };
  if (t) h['Authorization'] = t.startsWith('Bearer ') ? t : 'Bearer ' + t;
  return h;
}
function log(msg) { $('console-log').textContent = typeof msg === 'string' ? msg : JSON.stringify(msg, null, 2); }
async function refresh() {
  const res = await fetch('/admin/profiles', { headers: headers() });
  const data = await res.json();
  if (!res.ok) { log(data); return; }
  $('active-banner').textContent = '当前激活: ' + (data.active.activeProfileId || '无') + ' | Revision: ' + data.active.profileRevision + ' | 维护模式: ' + (data.active.maintenanceMode ? '开启(只读)' : '关闭');
  const tbody = $('profiles-tbody');
  tbody.innerHTML = '';
  for (const p of data.profiles) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td>' + p.id + '</td><td>' + p.kind + '/' + p.provider + (p.transport ? ' (' + p.transport + ')' : '') + '</td><td>' + p.datasetId + '</td><td><span class="badge ' + (p.verified ? 'ok' : 'warn') + '">' + (p.verified ? '已诊断' : '未诊断') + '</span></td><td><button type="button" data-diag="' + p.id + '">诊断</button></td>';
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll('button[data-diag]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-diag');
      const r = await fetch('/admin/profiles/' + encodeURIComponent(id) + '/diagnose', { method: 'POST', headers: headers() });
      const d = await r.json();
      $('diagnose-output').textContent = JSON.stringify(d, null, 2);
      await refresh();
    });
  });
}
$('btn-refresh').addEventListener('click', refresh);
$('btn-maint-on').addEventListener('click', async () => {
  const r = await fetch('/admin/maintenance', { method: 'POST', headers: headers(), body: JSON.stringify({ enabled: true }) });
  log(await r.json()); await refresh();
});
$('btn-maint-off').addEventListener('click', async () => {
  const r = await fetch('/admin/maintenance', { method: 'POST', headers: headers(), body: JSON.stringify({ enabled: false }) });
  log(await r.json()); await refresh();
});
$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const payload = {
    id: fd.get('id'), appId: fd.get('appId'), kind: fd.get('kind'),
    provider: fd.get('provider'), transport: fd.get('transport') || undefined,
    datasetId: fd.get('datasetId'), secretRef: fd.get('secretRef') || undefined,
    secretConfigured: Boolean(fd.get('secretRef'))
  };
  const r = await fetch('/admin/profiles', { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
  log(await r.json()); await refresh();
});
$('verify-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const r = await fetch('/admin/migrations/verify', { method: 'POST', headers: headers(), body: JSON.stringify({ bundleDir: fd.get('bundleDir'), expectedAppId: fd.get('expectedAppId') || undefined }) });
  $('migration-output').textContent = JSON.stringify(await r.json(), null, 2);
});
$('activate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const r = await fetch('/admin/profiles/' + encodeURIComponent(fd.get('profileId')) + '/activate', { method: 'POST', headers: headers(), body: JSON.stringify({ confirmDatasetId: fd.get('confirmDatasetId') }) });
  log(await r.json()); await refresh();
});
</script>
</body>
</html>`;
}

export function createConsoleApp(options: {
  readonly service: ConsoleService;
  readonly authVerifier: AuthVerifier;
}): Hono {
  const { service, authVerifier } = options;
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

  app.get("/console", (c) => c.html(renderConsoleHtml()));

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
              : 404
          : 500;
      return c.json({ error: err instanceof Error ? err.message : "Error" }, status);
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
