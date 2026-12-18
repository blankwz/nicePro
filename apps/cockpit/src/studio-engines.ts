import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DefaultSecretResolver } from "@nicepro/config";
import { redactString, type ExecutionContext, type SqlProvider, type TypedParameter } from "@nicepro/core";
import {
  assertSafeConnectionParams,
  assertValidSecretRefs,
  createSqlProviderFromProfile,
  type ProfileConnectionSpec,
} from "@nicepro/provider-factory";
import { cfFetch } from "./cf.js";
import type {
  DataViewConfig,
  ProjectDbSourceConfig,
  ProjectProfile,
  StudioSourceKind,
} from "./store.js";

const SENSITIVE_COL_RE = /secret|encrypted|password|passwd|token_hash|private_key|api_key|credential/i;

/* ==================== PERFORMANCE: CONNECTION POOLS & TTL CACHES ==================== */

const SQLITE_IDLE_MS = 60_000;
const PROVIDER_IDLE_MS = 90_000;
const INSPECT_TTL_MS = 30_000;
const SCHEMA_TTL_MS = 60_000;

interface PooledSqliteEntry {
  db: DatabaseSync;
  mtimeMs: number;
  timer: ReturnType<typeof setTimeout>;
}

interface PooledProviderEntry {
  provider: SqlProvider;
  timer: ReturnType<typeof setTimeout>;
}

const sqlitePool = new Map<string, PooledSqliteEntry>();
const providerPool = new Map<string, PooledProviderEntry>();
const inspectCache = new Map<
  string,
  { expires: number; sqliteMtime?: number; data: PublicStudioDataSource }
>();
const inFlightInspect = new Map<string, Promise<PublicStudioDataSource>>();
const tableSchemaCache = new Map<
  string,
  { expires: number; sqliteMtime?: number; columns: StudioColumnMeta[]; pk: string }
>();
const sqliteTablesCache = new Map<
  string,
  {
    mtimeMs: number;
    sizeBytes: number;
    rawTables: Array<{ name: string; row_count: number; pk: string; columns: StudioColumnMeta[] }>;
    explicitFks: StudioRelation[];
  }
>();
const consoleStateCache = new Map<string, { mtimeMs: number; state: ParsedConsoleState }>();

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}

function getSqliteMtime(dbPath: string): number {
  let mtime = 0;
  try {
    mtime = fs.statSync(dbPath).mtimeMs;
  } catch {
    return 0;
  }
  try {
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      const wm = fs.statSync(walPath).mtimeMs;
      if (wm > mtime) mtime = wm;
    }
  } catch {}
  return mtime;
}

function getPooledSqlite(dbPath: string): DatabaseSync {
  const key = path.resolve(dbPath);
  const mtimeMs = getSqliteMtime(key);
  const existing = sqlitePool.get(key);
  if (existing && existing.mtimeMs === mtimeMs) {
    clearTimeout(existing.timer);
    existing.timer = setTimeout(() => evictSqliteHandle(key), SQLITE_IDLE_MS);
    existing.timer.unref?.();
    return existing.db;
  }
  if (existing) evictSqliteHandle(key);

  const db = new DatabaseSync(key, { readOnly: true });
  try {
    db.exec("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;");
  } catch {
    // 部分只读环境忽略 pragma 调优
  }
  const timer = setTimeout(() => evictSqliteHandle(key), SQLITE_IDLE_MS);
  timer.unref?.();
  sqlitePool.set(key, { db, mtimeMs, timer });
  return db;
}

function evictSqliteHandle(key: string): void {
  const entry = sqlitePool.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  sqlitePool.delete(key);
  try {
    entry.db.close();
  } catch {}
}

function providerPoolKey(spec: ProfileConnectionSpec): string {
  return JSON.stringify({
    id: spec.id,
    provider: spec.provider,
    transport: spec.transport || "",
    datasetId: spec.datasetId,
    connection: spec.connection || {},
    secretRef: spec.secretRef || "",
    secretRefs: spec.secretRefs || {},
  });
}

function evictPooledProvider(key: string): void {
  const entry = providerPool.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  providerPool.delete(key);
  void entry.provider.close().catch(() => undefined);
}

export function invalidateStudioCaches(projectId?: string): void {
  if (!projectId) {
    inspectCache.clear();
    tableSchemaCache.clear();
    sqliteTablesCache.clear();
    consoleStateCache.clear();
    for (const k of [...sqlitePool.keys()]) evictSqliteHandle(k);
    for (const k of [...providerPool.keys()]) evictPooledProvider(k);
    return;
  }
  const prefix = `${projectId}::`;
  for (const k of [...inspectCache.keys()]) {
    if (k.startsWith(prefix)) inspectCache.delete(k);
  }
  for (const k of [...tableSchemaCache.keys()]) {
    if (k.startsWith(prefix)) tableSchemaCache.delete(k);
  }
}

export function closeAllStudioPools(): void {
  invalidateStudioCaches();
}

process.once("exit", () => {
  for (const k of [...sqlitePool.keys()]) evictSqliteHandle(k);
});

export interface EngineCapabilityBadge {
  key: string;
  label: string;
  supported: boolean;
}

export interface StudioColumnMeta {
  name: string;
  type: string;
  pk: boolean;
  nullable?: boolean;
}

export interface StudioRelation {
  from_table: string;
  from_column: string;
  to_table: string;
  to_column: string;
  source: "foreign_key" | "inferred";
}

export interface StudioTableSummary {
  name: string;
  label: string;
  description: string;
  row_count: number | null;
  pk?: string;
  columns?: StudioColumnMeta[];
  column_notes?: Record<string, string>;
  json_columns?: string[];
}

export interface StudioDataSource {
  id: string;
  kind: StudioSourceKind;
  category: "sql" | "http";
  origin: "cloudflare" | "console-state" | "project-local" | "manual" | "nicepro-api";
  label: string;
  engine_label: string;
  dialect: "sqlite-family" | "postgres" | "http";
  transport: string;
  active: boolean;
  editable: boolean;
  status: "ready" | "online" | "offline" | "needs_env" | "uninitialized" | "binding_only";
  status_text: string;
  dataset_id?: string;
  profile_id?: string;
  target_summary: string;
  size_bytes?: number | null;
  latency_ms?: number | null;
  cached?: boolean;
  capabilities: EngineCapabilityBadge[];
  tables: StudioTableSummary[];
  relations?: StudioRelation[];
  views: DataViewConfig[];
  error?: string;
  /** 仅服务端内部执行使用，返回给前端前会被剥离 */
  _internal?: {
    sqlitePath?: string;
    d1Id?: string;
    baseUrl?: string;
    profileSpec?: ProfileConnectionSpec;
  };
}

export type PublicStudioDataSource = Omit<StudioDataSource, "_internal">;

interface EngineStaticMeta {
  engine_label: string;
  category: "sql" | "http";
  dialect: "sqlite-family" | "postgres" | "http";
  default_transport: string;
  capabilities: EngineCapabilityBadge[];
}

export const ENGINE_META: Record<StudioSourceKind, EngineStaticMeta> = {
  sqlite: {
    engine_label: "SQLite",
    category: "sql",
    dialect: "sqlite-family",
    default_transport: "node:sqlite (只读)",
    capabilities: [
      { key: "atomicBatch", label: "原子批次", supported: true },
      { key: "interactiveTransactions", label: "交互事务", supported: true },
      { key: "jsonRead", label: "JSON 函数", supported: true },
      { key: "snapshotExport", label: "全库快照", supported: true },
    ],
  },
  postgres: {
    engine_label: "PostgreSQL",
    category: "sql",
    dialect: "postgres",
    default_transport: "pg (TCP 连接池)",
    capabilities: [
      { key: "atomicBatch", label: "原子批次", supported: true },
      { key: "interactiveTransactions", label: "同连接事务", supported: true },
      { key: "jsonRead", label: "JSONB", supported: true },
      { key: "snapshotExport", label: "逻辑导出", supported: true },
    ],
  },
  libsql: {
    engine_label: "libSQL",
    category: "sql",
    dialect: "sqlite-family",
    default_transport: "远程 HTTP/WS",
    capabilities: [
      { key: "atomicBatch", label: "原子批次", supported: true },
      { key: "remote", label: "远程接入", supported: true },
      { key: "jsonRead", label: "JSON 函数", supported: true },
      { key: "interactiveTransactions", label: "按服务端能力", supported: true },
    ],
  },
  d1: {
    engine_label: "Cloudflare D1",
    category: "sql",
    dialect: "sqlite-family",
    default_transport: "Cloudflare REST API",
    capabilities: [
      { key: "atomicBatch", label: "原子批次", supported: true },
      { key: "timeTravel", label: "30天 Time Travel", supported: true },
      { key: "interactiveTransactions", label: "交互事务", supported: false },
      { key: "snapshotExport", label: "分页快照", supported: true },
    ],
  },
  nicepro_http: {
    engine_label: "nicePro API",
    category: "http",
    dialect: "http",
    default_transport: "HTTP JSON 契约",
    capabilities: [
      { key: "contract", label: "统一业务接口", supported: true },
      { key: "redaction", label: "自动脱敏", supported: true },
      { key: "sqlTransactions", label: "直连 SQL 事务", supported: false },
    ],
  },
};

export function isReadOnlySql(raw: string): boolean {
  const cleaned = raw.trim().replace(/;+\s*$/, "");
  if (!cleaned) return false;
  if (cleaned.includes(";")) return false;
  if (!/^(SELECT|WITH|PRAGMA\s+table_info)\b/i.test(cleaned)) return false;
  if (
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|VACUUM|REINDEX|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|PRAGMA\s+(?!table_info))\b/i.test(
      cleaned
    )
  ) {
    return false;
  }
  return true;
}

export function redactRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (SENSITIVE_COL_RE.test(k) && v !== null && v !== undefined && v !== "") {
      out[k] = "[已脱敏]";
    } else if (typeof v === "bigint") {
      out[k] = v.toString();
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function stripSourceSuffix(title: string): string {
  return title
    .replace(/\s*[（(]\s*(?:Cloudflare\s*D1|D1|SQLite|PostgreSQL|PG|libSQL|实时\s*API|nicePro(?:\s*API)?)\s*[）)]\s*$/i, "")
    .trim();
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function makeExecCtx(appId: string, profileId: string): ExecutionContext {
  const controller = new AbortController();
  return {
    appId: appId || "nicepro-cockpit",
    profileId,
    profileRevision: "cockpit-readonly",
    requestId: `cockpit-${Date.now().toString(36)}`,
    principal: { id: "cockpit-operator", scopes: ["nicepro.admin", "read"] },
    signal: controller.signal,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超时 (${timeoutMs}ms)`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function summarizeTarget(
  provider: "sqlite" | "postgres" | "libsql" | "d1",
  connection?: Record<string, string | number | boolean>,
  secretRefs?: Record<string, string>,
  secretRef?: string,
  stateDir?: string
): { summary: string; missingEnvRefs: string[]; resolvedSqlitePath?: string } {
  const resolver = new DefaultSecretResolver({ env: process.env });
  const missingEnvRefs: string[] = [];
  const checkRef = (ref?: string) => {
    if (!ref) return;
    try {
      if (!resolver.has(ref)) missingEnvRefs.push(ref);
    } catch {
      missingEnvRefs.push(ref);
    }
  };

  if (provider === "sqlite") {
    const rawPath = String(connection?.filePath || connection?.file || "").trim();
    const resolved = rawPath && stateDir ? path.resolve(stateDir, rawPath) : rawPath;
    return {
      summary: resolved ? path.basename(resolved) : "未指定文件路径",
      missingEnvRefs,
      resolvedSqlitePath: resolved || undefined,
    };
  }

  if (provider === "postgres") {
    const dsnRef = secretRefs?.connectionString || secretRefs?.dsn || secretRef;
    if (dsnRef) checkRef(dsnRef);
    let summary = dsnRef ? `凭据引用 ${dsnRef}` : "缺少 secretRefs.connectionString";
    if (dsnRef && missingEnvRefs.length === 0) {
      try {
        const val = resolver.resolve(dsnRef);
        const u = new URL(val);
        const dbName = u.pathname.replace(/^\/+/, "") || "postgres";
        summary = `${u.hostname}${u.port ? `:${u.port}` : ""}/${dbName}`;
      } catch {
        summary = `PostgreSQL (${dsnRef})`;
      }
    }
    return { summary, missingEnvRefs };
  }

  if (provider === "libsql") {
    const url = String(connection?.url || "").trim();
    const tokenRef = secretRefs?.authToken || secretRefs?.token || secretRef;
    if (tokenRef && secretRefs?.authToken) checkRef(tokenRef);
    let summary = url || "缺少 connection.url";
    try {
      if (url) {
        const u = new URL(url);
        summary = `${u.protocol}//${u.host}`;
      }
    } catch {
      // keep raw non-secret url
    }
    return { summary, missingEnvRefs };
  }

  // d1
  const dbId = String(connection?.databaseId || "").trim();
  const apiTokenRef = secretRefs?.apiToken || secretRefs?.token || secretRef;
  if (apiTokenRef) checkRef(apiTokenRef);
  return {
    summary: dbId ? `D1 ${dbId.slice(0, 12)}…` : "Cloudflare D1",
    missingEnvRefs,
  };
}

interface RawConsoleStateProfile {
  id?: string;
  appId?: string;
  kind?: string;
  provider?: string;
  engine?: string;
  transport?: string;
  datasetId?: string;
  connection?: Record<string, string | number | boolean>;
  secretRef?: string;
  secretRefs?: Record<string, string>;
  filename?: string;
  path?: string;
  verified?: boolean;
}

interface ParsedConsoleState {
  activeProfileId?: string | null;
  profiles: RawConsoleStateProfile[];
}

export function readConsoleStateFile(stateFile?: string): ParsedConsoleState | null {
  if (!stateFile) return null;
  const resolved = path.resolve(stateFile);
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(resolved).mtimeMs;
  } catch {
    consoleStateCache.delete(resolved);
    return null;
  }
  const cached = consoleStateCache.get(resolved);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.state;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf-8")) as {
      activeProfileId?: string | null;
      profiles?: RawConsoleStateProfile[];
    };
    const state: ParsedConsoleState = {
      activeProfileId: parsed.activeProfileId ?? null,
      profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
    };
    consoleStateCache.set(resolved, { mtimeMs, state });
    return state;
  } catch {
    return null;
  }
}

function parseSqliteDdlForeignKeys(tableName: string, ddl?: string | null): StudioRelation[] {
  if (!ddl) return [];
  const out: StudioRelation[] = [];
  const seen = new Set<string>();
  const add = (fromCol: string, toTable: string, toCol: string) => {
    const k = `${tableName}.${fromCol}->${toTable}.${toCol}`.toLowerCase();
    if (seen.has(k) || !fromCol || !toTable) return;
    seen.add(k);
    out.push({
      from_table: tableName,
      from_column: fromCol,
      to_table: toTable,
      to_column: toCol || "id",
      source: "foreign_key",
    });
  };
  // 1. 表级 FOREIGN KEY ("col") REFERENCES "target" ("id")
  const tableFkRe =
    /FOREIGN\s+KEY\s*\(\s*["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*\)\s*REFERENCES\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*(?:\(\s*["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*\))?/gi;
  for (const m of ddl.matchAll(tableFkRe)) {
    add(m[1], m[2], m[3] || "id");
  }
  // 2. 列级 "col" TEXT REFERENCES "target"("id")
  const bodyMatch = ddl.match(/\(([\s\S]*)\)/);
  if (bodyMatch?.[1]) {
    for (const seg of bodyMatch[1].split(",")) {
      const s = seg.trim();
      if (/^(FOREIGN|PRIMARY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(s)) continue;
      const colMatch = s.match(/^["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s+[\s\S]*?\bREFERENCES\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*(?:\(\s*["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?\s*\))?/i);
      if (colMatch) {
        add(colMatch[1], colMatch[2], colMatch[3] || "id");
      }
    }
  }
  return out;
}

export function buildSchemaRelations(
  tables: StudioTableSummary[],
  explicitFks: StudioRelation[] = []
): StudioRelation[] {
  const tableByLower = new Map<string, StudioTableSummary>();
  for (const t of tables) tableByLower.set(t.name.toLowerCase(), t);

  const relations: StudioRelation[] = [];
  const seen = new Set<string>();

  for (const fk of explicitFks) {
    const fromTbl = tableByLower.get(fk.from_table.toLowerCase())?.name || fk.from_table;
    const toTbl = tableByLower.get(fk.to_table.toLowerCase())?.name;
    if (!toTbl) continue;
    const key = `${fromTbl}.${fk.from_column}->${toTbl}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    relations.push({
      from_table: fromTbl,
      from_column: fk.from_column,
      to_table: toTbl,
      to_column: fk.to_column || "id",
      source: "foreign_key",
    });
  }

  // 智能字段命名推断（如 item_id -> items.id, prompt_id -> prompts.id, warehouse_id -> warehouses.id）
  for (const t of tables) {
    for (const c of t.columns || []) {
      const m = c.name.match(/^([a-zA-Z][a-zA-Z0-9_]*)_id$/i);
      if (!m) continue;
      const stem = m[1].toLowerCase();
      const candidates = [
        stem,
        `${stem}s`,
        `${stem}es`,
        stem.endsWith("y") ? `${stem.slice(0, -1)}ies` : "",
      ].filter(Boolean);
      let target: StudioTableSummary | undefined;
      for (const cand of candidates) {
        const hit = tableByLower.get(cand);
        if (hit && hit.name !== t.name) {
          target = hit;
          break;
        }
      }
      if (!target) continue;
      const key = `${t.name}.${c.name}->${target.name}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const targetPk =
        target.columns?.find((tc) => tc.pk)?.name ||
        target.columns?.find((tc) => tc.name.toLowerCase() === "id")?.name ||
        target.pk ||
        "id";
      relations.push({
        from_table: t.name,
        from_column: c.name,
        to_table: target.name,
        to_column: targetPk,
        source: "inferred",
      });
    }
  }

  return relations;
}

export function listSqliteTablesDetailed(
  dbPath: string,
  tableDocs?: ProjectProfile["schema_docs"]
): StudioTableSummary[] {
  return listSqliteSchemaDetailed(dbPath, tableDocs).tables;
}

function listSqliteSchemaDetailed(
  dbPath: string,
  tableDocs?: ProjectProfile["schema_docs"]
): { tables: StudioTableSummary[]; relations: StudioRelation[] } {
  if (!dbPath) return { tables: [], relations: [] };
  const key = path.resolve(dbPath);
  const mtimeMs = getSqliteMtime(key);
  if (!mtimeMs) {
    sqliteTablesCache.delete(key);
    return { tables: [], relations: [] };
  }
  let cached = sqliteTablesCache.get(key);
  if (!cached || cached.mtimeMs !== mtimeMs) {
    const db = getPooledSqlite(key);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
      )
      .all() as Array<{ name: string }>;
    const explicitFks: StudioRelation[] = [];
    const rawTables = tables.map((t) => {
      const safe = quoteIdent(t.name);
      let rowCount = 0;
      let columns: StudioColumnMeta[] = [];
      let pk = "";
      try {
        const countRow = db.prepare(`SELECT COUNT(*) AS c FROM ${safe}`).get() as { c?: number } | undefined;
        rowCount = Number(countRow?.c || 0);
        const info = db.prepare(`PRAGMA table_info(${safe})`).all() as Array<{
          name: string;
          type?: string;
          notnull?: number;
          pk?: number;
        }>;
        columns = info.map((c) => ({
          name: c.name,
          type: c.type || "TEXT",
          pk: Number(c.pk || 0) > 0,
          nullable: Number(c.notnull || 0) === 0,
        }));
        pk = columns.find((c) => c.pk)?.name || columns[0]?.name || "";
        const fks = db.prepare(`PRAGMA foreign_key_list(${safe})`).all() as Array<{
          table?: string;
          from?: string;
          to?: string;
        }>;
        for (const fk of fks) {
          if (fk.table && fk.from) {
            explicitFks.push({
              from_table: t.name,
              from_column: String(fk.from),
              to_table: String(fk.table),
              to_column: String(fk.to || "id"),
              source: "foreign_key",
            });
          }
        }
      } catch {
        rowCount = -1;
      }
      return { name: t.name, row_count: rowCount, pk, columns };
    });
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(key).size;
    } catch {}
    cached = { mtimeMs, sizeBytes, rawTables, explicitFks };
    sqliteTablesCache.set(key, cached);
  }
  const summaries: StudioTableSummary[] = cached.rawTables.map((t) => {
    const doc = tableDocs?.tables?.[t.name];
    return {
      name: t.name,
      label: doc?.label || t.name,
      description: doc?.description || `SQLite 表 ${t.name}`,
      row_count: t.row_count,
      pk: t.pk,
      columns: t.columns,
      column_notes: doc?.columns,
      json_columns: doc?.json_columns,
    };
  });
  return {
    tables: summaries,
    relations: buildSchemaRelations(summaries, cached.explicitFks),
  };
}

export function queryLocalSqlite(
  dbPath: string,
  sql: string
): { rows: Array<Record<string, unknown>>; duration_ms: number } {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`本地 SQLite 文件不存在：${dbPath}`);
  }
  if (!isReadOnlySql(sql)) {
    throw new Error("数据看板仅允许只读 SELECT / WITH 查询");
  }
  const t0 = performance.now();
  const db = getPooledSqlite(dbPath);
  const stmt = db.prepare(sql);
  const rawRows = stmt.all() as Array<Record<string, unknown>>;
  return {
    rows: rawRows.map(redactRow),
    duration_ms: Number((performance.now() - t0).toFixed(2)),
  };
}

export async function queryD1ViaCloudflare(
  dbId: string,
  sql: string,
  params: unknown[] = []
): Promise<{ rows: Array<Record<string, unknown>>; duration_ms: number }> {
  if (!isReadOnlySql(sql)) {
    throw new Error("数据看板仅允许只读 SELECT / WITH 查询");
  }
  const t0 = Date.now();
  const res = await cfFetch<Array<{ results?: Array<Record<string, unknown>>; meta?: { duration?: number } }>>(
    `/accounts/{account_id}/d1/database/${encodeURIComponent(dbId)}/query`,
    { method: "POST", body: JSON.stringify({ sql, params }) }
  );
  const first = Array.isArray(res) ? res[0] : undefined;
  return {
    rows: (first?.results || []).map(redactRow),
    duration_ms: typeof first?.meta?.duration === "number" ? Number(first.meta.duration.toFixed(1)) : Date.now() - t0,
  };
}

async function withSqlProvider<T>(
  spec: ProfileConnectionSpec,
  fn: (provider: SqlProvider, ctx: ExecutionContext) => Promise<T>
): Promise<T> {
  const key = providerPoolKey(spec);
  let entry = providerPool.get(key);
  if (!entry) {
    const resolver = new DefaultSecretResolver({ env: process.env });
    const provider = await createSqlProviderFromProfile(spec, resolver);
    const timer = setTimeout(() => evictPooledProvider(key), PROVIDER_IDLE_MS);
    timer.unref?.();
    entry = { provider, timer };
    providerPool.set(key, entry);
  } else {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => evictPooledProvider(key), PROVIDER_IDLE_MS);
    entry.timer.unref?.();
  }
  const ctx = makeExecCtx(spec.appId || "nicepro-cockpit", spec.id);
  try {
    return await fn(entry.provider, ctx);
  } catch (err) {
    // 若底层连接损坏，驱逐缓存以便下次自动重建
    evictPooledProvider(key);
    throw err;
  }
}

function buildDeclaredTables(project: ProjectProfile): StudioTableSummary[] {
  const tables = project.schema_docs?.tables || {};
  return Object.entries(tables).map(([name, doc]) => ({
    name,
    label: doc.label || name,
    description: doc.description || "",
    row_count: null,
    json_columns: doc.json_columns,
  }));
}

function extractSqlTableName(sql?: string): string | undefined {
  if (!sql) return undefined;
  const m = sql.match(/\bFROM\s+["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?/i);
  return m?.[1];
}

function assignAndDedupeViews(project: ProjectProfile, sources: StudioDataSource[]): void {
  const configured = project.schema_docs?.views || [];

  for (const src of sources) {
    // 找出属于当前数据源的视图（按 source_id 精确匹配，或按 source kind 匹配）
    const matched = configured.filter((v) => {
      if (v.source_id) return v.source_id === src.id;
      return v.source === src.kind;
    });

    // 去重：若同一数据源下既有精选视图（如 hamster-items）又有自动生成的重复视图（np-d1-items），优先保留精选视图
    const curatedTables = new Set<string>();
    for (const v of matched) {
      if (!v.id.startsWith("np-d1-") && !v.id.startsWith("np-sqlite-") && !v.id.startsWith("auto-")) {
        const tbl = v.table || extractSqlTableName(v.sql);
        if (tbl) curatedTables.add(tbl.toLowerCase());
      }
    }

    const seenIds = new Set<string>();
    const cleaned: DataViewConfig[] = [];
    for (const v of matched) {
      if (seenIds.has(v.id)) continue;
      const isAuto = v.id.startsWith("np-d1-") || v.id.startsWith("np-sqlite-") || v.id.startsWith("auto-");
      const tbl = v.table || extractSqlTableName(v.sql);
      if (isAuto && tbl && curatedTables.has(tbl.toLowerCase())) {
        continue;
      }
      seenIds.add(v.id);
      cleaned.push({
        ...v,
        title: stripSourceSuffix(v.title) || v.title,
        source_id: src.id,
        table: tbl,
      });
    }
    src.views = cleaned;
  }
}

export function resolveProjectDataSources(project: ProjectProfile): StudioDataSource[] {
  const sources: StudioDataSource[] = [];
  const seenSqlitePaths = new Set<string>();
  const seenD1Ids = new Set<string>();
  const declaredTables = buildDeclaredTables(project);
  const activeEngineHint = (project.nicepro?.active_engine || "").toLowerCase();

  // 1. 解析 nicePro console-state.json 中配置的全部档案（支持 sqlite / postgres / libsql / d1）
  const stateFile = project.nicepro?.state_file;
  const parsedState = readConsoleStateFile(stateFile);
  const stateDir = stateFile ? path.dirname(stateFile) : undefined;

  if (parsedState?.profiles.length) {
    for (const prof of parsedState.profiles) {
      if (prof.kind === "http" || prof.provider === "http") continue;
      const rawProv = (prof.provider || prof.engine || prof.kind || "").toLowerCase();
      if (rawProv !== "sqlite" && rawProv !== "postgres" && rawProv !== "libsql" && rawProv !== "d1") {
        continue;
      }
      const provider = rawProv as "sqlite" | "postgres" | "libsql" | "d1";
      const meta = ENGINE_META[provider];
      const profileId = String(prof.id || `${provider}-profile`);
      const conn: Record<string, string | number | boolean> = { ...(prof.connection || {}) };
      if (provider === "sqlite" && !conn.filePath && !conn.file) {
        const legacy = prof.filename || prof.path;
        if (legacy) conn.filePath = legacy;
      }
      const target = summarizeTarget(provider, conn, prof.secretRefs, prof.secretRef, stateDir);
      if (provider === "sqlite" && target.resolvedSqlitePath) {
        conn.filePath = target.resolvedSqlitePath;
        seenSqlitePaths.add(path.resolve(target.resolvedSqlitePath).toLowerCase());
      }
      if (provider === "d1" && conn.databaseId) {
        seenD1Ids.add(String(conn.databaseId));
      }

      const transport =
        prof.transport ||
        (provider === "d1" ? "d1-rest" : meta.default_transport);
      const isBindingOnly = provider === "d1" && (transport === "binding" || transport === "d1-binding");
      const sqliteExists = provider === "sqlite" && Boolean(target.resolvedSqlitePath && fs.existsSync(target.resolvedSqlitePath));

      let status: StudioDataSource["status"] = "ready";
      let statusText = "可连接";
      if (isBindingOnly) {
        status = "binding_only";
        statusText = "仅 Workers Binding（需部署后或改用 D1 REST）";
      } else if (target.missingEnvRefs.length) {
        status = "needs_env";
        statusText = `缺少环境变量 ${target.missingEnvRefs.join(", ")}`;
      } else if (provider === "sqlite") {
        if (sqliteExists) {
          status = "ready";
          statusText = "本地文件就绪";
        } else {
          status = "uninitialized";
          statusText = "文件尚未初始化";
        }
      } else if (prof.verified) {
        status = "ready";
        statusText = "档案已验证";
      } else {
        status = "ready";
        statusText = "点击探查表结构";
      }

      const sqliteSchema = sqliteExists && target.resolvedSqlitePath
        ? listSqliteSchemaDetailed(target.resolvedSqlitePath, project.schema_docs)
        : null;
      const sqliteTables = sqliteSchema?.tables || [];
      const sqliteSize = sqliteExists && target.resolvedSqlitePath
        ? fs.statSync(target.resolvedSqlitePath).size
        : null;

      const profileSpec: ProfileConnectionSpec = {
        id: profileId,
        appId: prof.appId || project.nicepro?.app_id || project.id,
        kind: "sql",
        provider,
        transport: prof.transport,
        datasetId: prof.datasetId || `${project.id}-default`,
        connection: conn,
        secretRef: prof.secretRef,
        secretRefs: prof.secretRefs,
      };

      sources.push({
        id: `profile:${profileId}`,
        kind: provider,
        category: "sql",
        origin: "console-state",
        label: `${meta.engine_label} · ${profileId}`,
        engine_label: meta.engine_label,
        dialect: meta.dialect,
        transport,
        active: Boolean(parsedState.activeProfileId && parsedState.activeProfileId === profileId),
        editable: false,
        status,
        status_text: statusText,
        dataset_id: prof.datasetId,
        profile_id: profileId,
        target_summary: target.summary,
        size_bytes: sqliteSize,
        capabilities: meta.capabilities,
        tables: sqliteTables.length ? sqliteTables : declaredTables,
        relations: sqliteSchema?.relations,
        views: [],
        _internal: {
          sqlitePath: provider === "sqlite" ? target.resolvedSqlitePath : undefined,
          profileSpec,
        },
      });
    }
  }

  // 2. 项目级手动挂载的多数据库源（project.db_sources）
  for (const cfg of project.db_sources || []) {
    const meta = ENGINE_META[cfg.provider];
    if (!meta) continue;
    const conn = { ...(cfg.connection || {}) };
    const target = summarizeTarget(cfg.provider, conn, cfg.secret_refs, undefined, undefined);
    if (cfg.provider === "sqlite" && target.resolvedSqlitePath) {
      seenSqlitePaths.add(path.resolve(target.resolvedSqlitePath).toLowerCase());
    }
    if (cfg.provider === "d1" && conn.databaseId) {
      seenD1Ids.add(String(conn.databaseId));
    }
    const sqliteExists = cfg.provider === "sqlite" && Boolean(target.resolvedSqlitePath && fs.existsSync(target.resolvedSqlitePath));
    let status: StudioDataSource["status"] = "ready";
    let statusText = "可连接";
    if (target.missingEnvRefs.length) {
      status = "needs_env";
      statusText = `缺少环境变量 ${target.missingEnvRefs.join(", ")}`;
    } else if (cfg.provider === "sqlite") {
      status = sqliteExists ? "ready" : "uninitialized";
      statusText = sqliteExists ? "本地文件就绪" : "SQLite 文件不存在";
    }

    const sqliteSchema = sqliteExists && target.resolvedSqlitePath
      ? listSqliteSchemaDetailed(target.resolvedSqlitePath, project.schema_docs)
      : null;
    const sqliteTables = sqliteSchema?.tables || [];
    const sqliteSize = sqliteExists && target.resolvedSqlitePath
      ? fs.statSync(target.resolvedSqlitePath).size
      : null;

    const profileSpec: ProfileConnectionSpec = {
      id: cfg.id,
      appId: project.nicepro?.app_id || project.id,
      kind: "sql",
      provider: cfg.provider,
      transport: cfg.transport || (cfg.provider === "d1" ? "d1-rest" : undefined),
      datasetId: cfg.dataset_id || `${project.id}-${cfg.id}`,
      connection: conn,
      secretRefs: cfg.secret_refs,
    };

    sources.push({
      id: `manual:${cfg.id}`,
      kind: cfg.provider,
      category: "sql",
      origin: "manual",
      label: cfg.label || `${meta.engine_label} · ${cfg.id}`,
      engine_label: meta.engine_label,
      dialect: meta.dialect,
      transport: cfg.transport || meta.default_transport,
      active: false,
      editable: true,
      status,
      status_text: statusText,
      dataset_id: cfg.dataset_id,
      profile_id: cfg.id,
      target_summary: target.summary,
      size_bytes: sqliteSize,
      capabilities: meta.capabilities,
      tables: sqliteTables.length ? sqliteTables : declaredTables,
      relations: sqliteSchema?.relations,
      views: [],
      _internal: {
        sqlitePath: cfg.provider === "sqlite" ? target.resolvedSqlitePath : undefined,
        profileSpec,
      },
    });
  }

  // 3. 项目绑定的 Cloudflare D1（通过 Wrangler OAuth）
  if (project.d1_id && !seenD1Ids.has(project.d1_id)) {
    const meta = ENGINE_META.d1;
    sources.push({
      id: `d1:${project.d1_id}`,
      kind: "d1",
      category: "sql",
      origin: "cloudflare",
      label: project.d1_name ? `Cloudflare D1 · ${project.d1_name}` : "Cloudflare D1",
      engine_label: meta.engine_label,
      dialect: meta.dialect,
      transport: "Cloudflare OAuth / REST",
      active: activeEngineHint === "d1" || !sources.some((s) => s.active),
      editable: false,
      status: "ready",
      status_text: "云端 D1 已绑定",
      target_summary: project.d1_name || project.d1_id,
      size_bytes: null,
      capabilities: meta.capabilities,
      tables: declaredTables,
      views: [],
      _internal: {
        d1Id: project.d1_id,
      },
    });
  }

  // 4. 项目直连的本地 SQLite 文件（local_sqlite_path）
  if (project.local_sqlite_path) {
    const resolved = path.resolve(project.local_sqlite_path);
    if (!seenSqlitePaths.has(resolved.toLowerCase())) {
      const exists = fs.existsSync(resolved);
      const meta = ENGINE_META.sqlite;
      const sqliteSchema = exists ? listSqliteSchemaDetailed(resolved, project.schema_docs) : null;
      const sqliteTables = sqliteSchema?.tables || [];
      const sizeBytes = exists ? fs.statSync(resolved).size : null;
      sources.push({
        id: "sqlite:local",
        kind: "sqlite",
        category: "sql",
        origin: "project-local",
        label: `本地 SQLite · ${path.basename(resolved)}`,
        engine_label: meta.engine_label,
        dialect: meta.dialect,
        transport: meta.default_transport,
        active: activeEngineHint === "sqlite" && !sources.some((s) => s.active),
        editable: false,
        status: exists ? "ready" : "uninitialized",
        status_text: exists ? "本地文件就绪" : "本地文件不存在",
        target_summary: path.basename(resolved),
        size_bytes: sizeBytes,
        capabilities: meta.capabilities,
        tables: sqliteTables.length ? sqliteTables : declaredTables,
        relations: sqliteSchema?.relations,
        views: [],
        _internal: {
          sqlitePath: resolved,
        },
      });
    }
  }

  // 5. nicePro 实时 HTTP API（独立于 SQL Provider，严禁冒充 SQL 数据库）
  if (project.nicepro?.base_url) {
    const meta = ENGINE_META.nicepro_http;
    sources.push({
      id: "nicepro_http",
      kind: "nicepro_http",
      category: "http",
      origin: "nicepro-api",
      label: `nicePro 实时 API`,
      engine_label: meta.engine_label,
      dialect: "http",
      transport: meta.default_transport,
      active: !sources.some((s) => s.active),
      editable: false,
      status: "ready",
      status_text: `服务地址 ${project.nicepro.base_url}`,
      target_summary: project.nicepro.base_url,
      size_bytes: null,
      capabilities: meta.capabilities,
      tables: declaredTables,
      views: [],
      _internal: {
        baseUrl: project.nicepro.base_url,
      },
    });
  }

  // 确保至多一个 active 标记，若没有则标第一个可用源
  if (sources.length && !sources.some((s) => s.active)) {
    const firstReady = sources.find((s) => s.status === "ready") || sources[0];
    firstReady.active = true;
  }

  assignAndDedupeViews(project, sources);
  return sources;
}

export function stripInternalSource(src: StudioDataSource): PublicStudioDataSource {
  const { _internal: _ignored, ...pub } = src;
  return pub;
}

function warmTableSchemaCache(
  projectId: string,
  sourceId: string,
  tables: StudioTableSummary[],
  sqliteMtime?: number
): void {
  const expires = Date.now() + SCHEMA_TTL_MS;
  for (const t of tables) {
    if (t.columns && t.columns.length > 0) {
      const pk = t.pk || t.columns.find((c) => c.pk)?.name || t.columns[0]?.name || "";
      tableSchemaCache.set(`${projectId}::${sourceId}::${t.name}`, {
        expires,
        sqliteMtime,
        columns: t.columns,
        pk,
      });
    }
  }
}

export async function inspectDataSource(
  project: ProjectProfile,
  source: StudioDataSource,
  opts: { forceRefresh?: boolean } = {}
): Promise<PublicStudioDataSource> {
  const cacheKey = `${project.id}::${source.id}`;
  const sqlitePath = source.kind === "sqlite" ? source._internal?.sqlitePath : undefined;
  const curSqliteMtime = sqlitePath ? getSqliteMtime(path.resolve(sqlitePath)) : undefined;

  if (!opts.forceRefresh) {
    const cached = inspectCache.get(cacheKey);
    if (
      cached &&
      Date.now() < cached.expires &&
      (sqlitePath === undefined || cached.sqliteMtime === curSqliteMtime)
    ) {
      return { ...cached.data, cached: true, latency_ms: 0 };
    }
    const existingFlight = inFlightInspect.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const run = inspectDataSourceUncached(project, source, curSqliteMtime).then((res) => {
    // 仅缓存成功/在线结果（离线/缺环境变量不长缓存，便于用户补齐后立即生效）
    if (res.status === "online") {
      inspectCache.set(cacheKey, {
        expires: Date.now() + INSPECT_TTL_MS,
        sqliteMtime: curSqliteMtime,
        data: res,
      });
      warmTableSchemaCache(project.id, source.id, res.tables, curSqliteMtime);
    }
    return res;
  });

  inFlightInspect.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (inFlightInspect.get(cacheKey) === run) {
      inFlightInspect.delete(cacheKey);
    }
  }
}

async function inspectDataSourceUncached(
  project: ProjectProfile,
  source: StudioDataSource,
  _sqliteMtime?: number
): Promise<PublicStudioDataSource> {
  const t0 = performance.now();
  const elapsed = () => Number((performance.now() - t0).toFixed(1));
  const tableDocs = project.schema_docs?.tables || {};

  try {
    if (source.kind === "sqlite") {
      const dbPath = source._internal?.sqlitePath;
      if (!dbPath || !fs.existsSync(dbPath)) {
        return {
          ...stripInternalSource(source),
          status: "uninitialized",
          status_text: dbPath ? `文件不存在：${path.basename(dbPath)}` : "未配置 SQLite 文件路径",
          latency_ms: elapsed(),
          cached: false,
        };
      }
      const { tables, relations } = listSqliteSchemaDetailed(dbPath, project.schema_docs);
      const sizeBytes = fs.statSync(dbPath).size;
      return {
        ...stripInternalSource(source),
        status: "online",
        status_text: `本地只读连接正常 · ${tables.length} 张表`,
        size_bytes: sizeBytes,
        latency_ms: elapsed(),
        cached: false,
        tables,
        relations,
      };
    }

    if (source.kind === "d1" && source._internal?.d1Id) {
      const dbId = source._internal.d1Id;
      const tblRes = await queryD1ViaCloudflare(
        dbId,
        "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
      );
      const explicitFks: StudioRelation[] = [];
      for (const r of tblRes.rows) {
        explicitFks.push(...parseSqliteDdlForeignKeys(String(r.name || ""), typeof r.sql === "string" ? r.sql : null));
      }
      const tables = await mapWithConcurrency(tblRes.rows, 6, async (r): Promise<StudioTableSummary> => {
        const name = String(r.name || "");
        const doc = tableDocs[name];
        try {
          const [cntRes, infoRes] = await Promise.all([
            queryD1ViaCloudflare(dbId, `SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`),
            queryD1ViaCloudflare(dbId, `PRAGMA table_info(${quoteIdent(name)})`),
          ]);
          const cols: StudioColumnMeta[] = infoRes.rows.map((c) => ({
            name: String(c.name || ""),
            type: String(c.type || "TEXT"),
            pk: Number(c.pk || 0) > 0,
            nullable: Number(c.notnull || 0) === 0,
          }));
          return {
            name,
            label: doc?.label || name,
            description: doc?.description || `Cloudflare D1 表 ${name}`,
            row_count: Number(cntRes.rows[0]?.c ?? 0),
            pk: cols.find((c) => c.pk)?.name || cols[0]?.name || "",
            columns: cols,
            column_notes: doc?.columns,
            json_columns: doc?.json_columns,
          };
        } catch {
          return {
            name,
            label: doc?.label || name,
            description: doc?.description || `Cloudflare D1 表 ${name}`,
            row_count: -1,
            column_notes: doc?.columns,
            json_columns: doc?.json_columns,
          };
        }
      });
      return {
        ...stripInternalSource(source),
        status: "online",
        status_text: `云端 D1 正常 · ${tables.length} 张表`,
        latency_ms: elapsed(),
        cached: false,
        tables,
        relations: buildSchemaRelations(tables, explicitFks),
      };
    }

    if (source.kind === "postgres" && source._internal?.profileSpec) {
      const spec = source._internal.profileSpec;
      return await withTimeout(
        withSqlProvider(spec, async (provider, ctx) => {
          const desc = await provider.describe();
          // 批量查询 public 下全部表、列、主键、外键与库大小（消除 N+1 逐表探查）
          const [tblQ, sizeQ, allColsQ, allPksQ, allFksQ] = await Promise.all([
            provider.execute<{ table_name: string }>(
              {
                sql: "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type IN ('BASE TABLE', 'VIEW') ORDER BY table_name",
                params: [],
                operationId: "cockpit.pg.tables",
                readOnly: true,
              },
              ctx
            ),
            provider
              .execute<{ bytes: string | number }>(
                {
                  sql: "SELECT pg_database_size(current_database()) AS bytes",
                  params: [],
                  operationId: "cockpit.pg.size",
                  readOnly: true,
                },
                ctx
              )
              .catch(() => null),
            provider.execute<{
              table_name: string;
              column_name: string;
              data_type: string;
              is_nullable: string;
            }>(
              {
                sql: "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position",
                params: [],
                operationId: "cockpit.pg.all_columns",
                readOnly: true,
              },
              ctx
            ),
            provider.execute<{ table_name: string; column_name: string }>(
              {
                sql: "SELECT tc.table_name, kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'",
                params: [],
                operationId: "cockpit.pg.all_pks",
                readOnly: true,
              },
              ctx
            ),
            provider
              .execute<{
                from_table: string;
                from_column: string;
                to_table: string;
                to_column: string;
              }>(
                {
                  sql: "SELECT kcu.table_name AS from_table, kcu.column_name AS from_column, ccu.table_name AS to_table, ccu.column_name AS to_column FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'",
                  params: [],
                  operationId: "cockpit.pg.all_fks",
                  readOnly: true,
                },
                ctx
              )
              .catch(() => ({ rows: [] })),
          ]);

          const pkByTable = new Map<string, Set<string>>();
          for (const p of allPksQ.rows) {
            const t = String(p.table_name);
            let set = pkByTable.get(t);
            if (!set) {
              set = new Set();
              pkByTable.set(t, set);
            }
            set.add(String(p.column_name));
          }

          const colsByTable = new Map<string, StudioColumnMeta[]>();
          for (const c of allColsQ.rows) {
            const t = String(c.table_name);
            let list = colsByTable.get(t);
            if (!list) {
              list = [];
              colsByTable.set(t, list);
            }
            const colName = String(c.column_name);
            list.push({
              name: colName,
              type: String(c.data_type || "text").toUpperCase(),
              pk: pkByTable.get(t)?.has(colName) || false,
              nullable: c.is_nullable !== "NO",
            });
          }

          const tables = await mapWithConcurrency(tblQ.rows, 6, async (row): Promise<StudioTableSummary> => {
            const name = String(row.table_name);
            const doc = tableDocs[name];
            const cols = colsByTable.get(name) || [];
            let rowCount = -1;
            try {
              const cntQ = await provider.execute<{ c: string | number }>(
                {
                  sql: `SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`,
                  params: [],
                  operationId: "cockpit.pg.count",
                  readOnly: true,
                },
                ctx
              );
              rowCount = Number(cntQ.rows[0]?.c ?? 0);
            } catch {
              rowCount = -1;
            }
            return {
              name,
              label: doc?.label || name,
              description: doc?.description || `PostgreSQL 表 ${name}`,
              row_count: rowCount,
              pk: cols.find((c) => c.pk)?.name || cols[0]?.name || "",
              columns: cols,
              column_notes: doc?.columns,
              json_columns: doc?.json_columns,
            };
          });

          const explicitFks: StudioRelation[] = (allFksQ?.rows || []).map((f) => ({
            from_table: String(f.from_table),
            from_column: String(f.from_column),
            to_table: String(f.to_table),
            to_column: String(f.to_column || "id"),
            source: "foreign_key",
          }));

          return {
            ...stripInternalSource(source),
            status: "online",
            status_text: `PostgreSQL 正常 · ${tables.length} 张表`,
            transport: desc.transport || source.transport,
            size_bytes: sizeQ?.rows?.[0]?.bytes ? Number(sizeQ.rows[0].bytes) : null,
            latency_ms: elapsed(),
            cached: false,
            tables,
            relations: buildSchemaRelations(tables, explicitFks),
          };
        }),
        8000,
        "PostgreSQL 探查"
      );
    }

    if ((source.kind === "libsql" || source.kind === "d1") && source._internal?.profileSpec) {
      const spec = source._internal.profileSpec;
      return await withTimeout(
        withSqlProvider(spec, async (provider, ctx) => {
          const desc = await provider.describe();
          const tblQ = await provider.execute<{ name: string; sql?: string }>(
            {
              sql: "SELECT name, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
              params: [],
              operationId: "cockpit.sql.tables",
              readOnly: true,
            },
            ctx
          );
          const explicitFks: StudioRelation[] = [];
          for (const r of tblQ.rows) {
            explicitFks.push(...parseSqliteDdlForeignKeys(String(r.name || ""), typeof r.sql === "string" ? r.sql : null));
          }
          const tables = await mapWithConcurrency(tblQ.rows, 6, async (row): Promise<StudioTableSummary> => {
            const name = String(row.name);
            const doc = tableDocs[name];
            try {
              const [cntQ, infoQ] = await Promise.all([
                provider.execute<{ c: number }>(
                  {
                    sql: `SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`,
                    params: [],
                    operationId: "cockpit.sql.count",
                    readOnly: true,
                  },
                  ctx
                ),
                provider.execute<{ name: string; type?: string; notnull?: number; pk?: number }>(
                  {
                    sql: `PRAGMA table_info(${quoteIdent(name)})`,
                    params: [],
                    operationId: "cockpit.sql.info",
                    readOnly: true,
                  },
                  ctx
                ),
              ]);
              const cols: StudioColumnMeta[] = infoQ.rows.map((c) => ({
                name: String(c.name || ""),
                type: String(c.type || "TEXT"),
                pk: Number(c.pk || 0) > 0,
                nullable: Number(c.notnull || 0) === 0,
              }));
              return {
                name,
                label: doc?.label || name,
                description: doc?.description || `${source.engine_label} 表 ${name}`,
                row_count: Number(cntQ.rows[0]?.c ?? 0),
                pk: cols.find((c) => c.pk)?.name || cols[0]?.name || "",
                columns: cols,
                column_notes: doc?.columns,
                json_columns: doc?.json_columns,
              };
            } catch {
              return {
                name,
                label: doc?.label || name,
                description: doc?.description || `${source.engine_label} 表 ${name}`,
                row_count: -1,
                column_notes: doc?.columns,
                json_columns: doc?.json_columns,
              };
            }
          });
          return {
            ...stripInternalSource(source),
            status: "online",
            status_text: `${source.engine_label} 正常 · ${tables.length} 张表`,
            transport: desc.transport || source.transport,
            latency_ms: elapsed(),
            cached: false,
            tables,
            relations: buildSchemaRelations(tables, explicitFks),
          };
        }),
        8000,
        `${source.engine_label} 探查`
      );
    }

    if (source.kind === "nicepro_http" && source._internal?.baseUrl) {
      const clean = source._internal.baseUrl.replace(/\/+$/, "");
      const [hResp, rResp] = await Promise.all([
        fetch(`${clean}/health`, { signal: AbortSignal.timeout(2500) }),
        fetch(`${clean}/ready`, { signal: AbortSignal.timeout(2500) }).catch(() => null),
      ]);
      const readyJson = rResp ? ((await rResp.json().catch(() => null)) as Record<string, unknown> | null) : null;
      const readyEngine =
        readyJson && typeof readyJson.provider === "string"
          ? readyJson.provider.toUpperCase()
          : project.nicepro?.active_engine?.toUpperCase() || "";
      return {
        ...stripInternalSource(source),
        status: hResp.ok ? "online" : "offline",
        status_text: hResp.ok
          ? rResp?.ok
            ? `服务在线${readyEngine ? ` · 底层 ${readyEngine}` : ""}`
            : "服务在线但 /ready 未就绪"
          : `HTTP ${hResp.status}`,
        latency_ms: elapsed(),
        cached: false,
      };
    }

    return {
      ...stripInternalSource(source),
      status: "offline",
      status_text: "无法识别的数据源配置",
      latency_ms: elapsed(),
      cached: false,
    };
  } catch (err) {
    const safeMsg = redactString(err instanceof Error ? err.message : String(err));
    const missingEnv = /Missing required secret/i.test(safeMsg);
    return {
      ...stripInternalSource(source),
      status: missingEnv ? "needs_env" : "offline",
      status_text: missingEnv ? "缺少环境变量凭据" : "连接不可用",
      error: safeMsg,
      latency_ms: elapsed(),
      cached: false,
    };
  }
}

export interface ExplainPlanResult {
  dialect: "sqlite-family" | "postgres";
  engine_label: string;
  explain_sql: string;
  uses_index: boolean;
  has_full_scan: boolean;
  verdict: "index" | "full_scan" | "neutral";
  verdict_label: string;
  lines: string[];
  raw_rows: Array<Record<string, unknown>>;
  duration_ms: number;
}

export async function explainReadOnlySqlOnSource(
  source: StudioDataSource,
  sql: string
): Promise<ExplainPlanResult> {
  const cleaned = sql.trim().replace(/;+\s*$/, "");
  if (!isReadOnlySql(cleaned)) {
    throw new Error("执行计划仅支持只读 SELECT / WITH 查询");
  }
  const isPg = source.dialect === "postgres";
  const explainSql = isPg ? `EXPLAIN (FORMAT TEXT) ${cleaned}` : `EXPLAIN QUERY PLAN ${cleaned}`;
  const t0 = performance.now();

  let rawRows: Array<Record<string, unknown>> = [];
  if (source.kind === "sqlite") {
    const dbPath = source._internal?.sqlitePath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new Error(`本地 SQLite 文件不存在：${dbPath || source.target_summary}`);
    }
    const db = getPooledSqlite(dbPath);
    rawRows = db.prepare(explainSql).all() as Array<Record<string, unknown>>;
  } else if (source.kind === "d1" && source._internal?.d1Id) {
    const res = await cfFetch<Array<{ results?: Array<Record<string, unknown>> }>>(
      `/accounts/{account_id}/d1/database/${encodeURIComponent(source._internal.d1Id)}/query`,
      { method: "POST", body: JSON.stringify({ sql: explainSql, params: [] }) }
    );
    rawRows = Array.isArray(res) && res[0]?.results ? res[0].results : [];
  } else if (source._internal?.profileSpec) {
    rawRows = await withTimeout(
      withSqlProvider(source._internal.profileSpec, async (provider, ctx) => {
        const res = await provider.execute<Record<string, unknown>>(
          {
            sql: explainSql,
            params: [],
            operationId: "cockpit.studio.explain",
            readOnly: true,
          },
          ctx
        );
        return res.rows || [];
      }),
      10_000,
      `${source.engine_label} 执行计划`
    );
  } else {
    throw new Error(`数据源 ${source.label} 不支持 SQL 执行计划`);
  }

  const lines = rawRows.map((row) => {
    if (isPg) {
      return String(row["QUERY PLAN"] ?? Object.values(row)[0] ?? "");
    }
    const detail = row.detail ?? row.DETAIL ?? Object.values(row).join(" ");
    return String(detail);
  });

  const joined = lines.join("\n");
  const usesIndex = isPg
    ? /(Index Scan|Index Only Scan|Bitmap Index Scan)/i.test(joined)
    : /(USING\s+(?:COVERING\s+)?INDEX|USING\s+INTEGER\s+PRIMARY\s+KEY|SEARCH\s+)/i.test(joined);
  const hasFullScan = isPg
    ? /\bSeq Scan\b/i.test(joined)
    : /\bSCAN\b(?![^(\n]*USING\s+(?:COVERING\s+)?INDEX)/i.test(joined);

  let verdict: ExplainPlanResult["verdict"] = "neutral";
  let verdictLabel = "执行计划已生成";
  if (usesIndex && !hasFullScan) {
    verdict = "index";
    verdictLabel = "已命中索引（无全表扫描）";
  } else if (hasFullScan && usesIndex) {
    verdict = "full_scan";
    verdictLabel = "部分命中索引，仍含全表扫描";
  } else if (hasFullScan) {
    verdict = "full_scan";
    verdictLabel = "检测到全表扫描（大表建议建索引）";
  }

  return {
    dialect: isPg ? "postgres" : "sqlite-family",
    engine_label: source.engine_label,
    explain_sql: explainSql,
    uses_index: usesIndex,
    has_full_scan: hasFullScan,
    verdict,
    verdict_label: verdictLabel,
    lines,
    raw_rows: rawRows,
    duration_ms: Number((performance.now() - t0).toFixed(2)),
  };
}

export async function executeReadOnlySqlOnSource(
  source: StudioDataSource,
  sql: string
): Promise<{ rows: Array<Record<string, unknown>>; duration_ms: number }> {
  if (!isReadOnlySql(sql)) {
    throw new Error("数据看板仅允许只读 SELECT / WITH 查询");
  }
  if (source.kind === "sqlite") {
    const dbPath = source._internal?.sqlitePath;
    if (!dbPath) throw new Error("未配置本地 SQLite 文件路径");
    return queryLocalSqlite(dbPath, sql);
  }
  if (source.kind === "d1" && source._internal?.d1Id) {
    return queryD1ViaCloudflare(source._internal.d1Id, sql);
  }
  if (source._internal?.profileSpec) {
    const t0 = performance.now();
    return await withTimeout(
      withSqlProvider(source._internal.profileSpec, async (provider, ctx) => {
        const res = await provider.execute<Record<string, unknown>>(
          {
            sql,
            params: [],
            operationId: "cockpit.studio.query",
            readOnly: true,
          },
          ctx
        );
        return {
          rows: (res.rows || []).map(redactRow),
          duration_ms: Number((performance.now() - t0).toFixed(2)),
        };
      }),
      10_000,
      `${source.engine_label} 查询`
    );
  }
  throw new Error(`数据源 ${source.label} 不支持直接 SQL 查询`);
}

async function resolveSingleTableColumnsOnSqlite(
  db: DatabaseSync,
  tableName: string
): Promise<{ exists: boolean; columns: StudioColumnMeta[]; pk: string }> {
  const found = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'"
    )
    .get(tableName) as { name?: string } | undefined;
  if (!found?.name) return { exists: false, columns: [], pk: "" };
  const info = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as Array<{
    name: string;
    type?: string;
    notnull?: number;
    pk?: number;
  }>;
  const columns: StudioColumnMeta[] = info.map((c) => ({
    name: c.name,
    type: c.type || "TEXT",
    pk: Number(c.pk || 0) > 0,
    nullable: Number(c.notnull || 0) === 0,
  }));
  const pk = columns.find((c) => c.pk)?.name || columns[0]?.name || "";
  return { exists: true, columns, pk };
}

export async function browseTableOnSource(
  project: ProjectProfile,
  source: StudioDataSource,
  tableName: string,
  opts: { page?: number; limit?: number; search?: string; sort?: string; dir?: "ASC" | "DESC" }
): Promise<{
  table: string;
  pk: string;
  columns: StudioColumnMeta[];
  total: number;
  page: number;
  limit: number;
  rows: Array<Record<string, unknown>>;
  duration_ms: number;
}> {
  const page = Math.max(1, opts.page || 1);
  const limit = Math.max(1, Math.min(200, opts.limit || 50));
  const offset = (page - 1) * limit;
  const search = (opts.search || "").trim();
  const dir = opts.dir === "ASC" ? "ASC" : "DESC";
  const cleanTable = tableName.trim();
  if (!cleanTable) throw new Error("缺少要浏览的表名");
  const safeTable = quoteIdent(cleanTable);
  const schemaKey = `${project.id}::${source.id}::${cleanTable}`;
  const t0 = performance.now();
  const elapsed = () => Number((performance.now() - t0).toFixed(2));

  if (source.status === "binding_only") {
    throw new Error(`${source.label} 仅支持 Cloudflare Workers Binding，无法在本地 Node 进程直接读取`);
  }
  if (source.status === "needs_env") {
    throw new Error(`${source.label}：${source.status_text}，请先配置环境变量后重试`);
  }

  // 1. 本地 SQLite（复用常驻只读连接 + Schema 缓存 + LIMIT+1 智能省略 COUNT(*)）
  if (source.kind === "sqlite") {
    const dbPath = source._internal?.sqlitePath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new Error(`本地 SQLite 文件不存在或尚未初始化：${dbPath || source.target_summary}`);
    }
    const resolvedPath = path.resolve(dbPath);
    const curMtime = getSqliteMtime(resolvedPath);
    const db = getPooledSqlite(resolvedPath);

    let columns: StudioColumnMeta[];
    let pk: string;
    const cachedSchema = tableSchemaCache.get(schemaKey);
    if (cachedSchema && Date.now() < cachedSchema.expires && cachedSchema.sqliteMtime === curMtime) {
      columns = cachedSchema.columns;
      pk = cachedSchema.pk;
    } else {
      const meta = await resolveSingleTableColumnsOnSqlite(db, cleanTable);
      if (!meta.exists) {
        throw new Error(`在 ${source.label} 中未找到表「${cleanTable}」`);
      }
      columns = meta.columns;
      pk = meta.pk;
      tableSchemaCache.set(schemaKey, {
        expires: Date.now() + SCHEMA_TTL_MS,
        sqliteMtime: curMtime,
        columns,
        pk,
      });
    }

    const colNames = columns.map((c) => c.name);
    const orderCol = opts.sort && colNames.includes(opts.sort) ? opts.sort : pk;
    const orderClause = orderCol ? `ORDER BY ${quoteIdent(orderCol)} ${dir}` : "";

    let whereSql = "";
    const params: string[] = [];
    if (search && colNames.length) {
      whereSql = `WHERE (${colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) LIKE ?`).join(" OR ")})`;
      const pat = `%${search}%`;
      for (let i = 0; i < colNames.length; i++) params.push(pat);
    }

    const rawPlus = db
      .prepare(`SELECT * FROM ${safeTable} ${whereSql} ${orderClause} LIMIT ? OFFSET ?`)
      .all(...params, limit + 1, offset) as Array<Record<string, unknown>>;

    let total: number;
    let pageRows: Array<Record<string, unknown>>;
    if (rawPlus.length <= limit && (offset === 0 || rawPlus.length > 0)) {
      total = offset + rawPlus.length;
      pageRows = rawPlus;
    } else {
      pageRows = rawPlus.slice(0, limit);
      const cnt = db.prepare(`SELECT COUNT(*) AS c FROM ${safeTable} ${whereSql}`).get(...params) as { c?: number };
      total = Number(cnt?.c ?? 0);
    }
    return {
      table: cleanTable,
      pk,
      columns,
      total,
      page,
      limit,
      rows: pageRows.map(redactRow),
      duration_ms: elapsed(),
    };
  }

  // 2. Cloudflare D1（Schema 缓存 + LIMIT+1 智能省略 COUNT(*)，单页表仅 1 次 REST 往返）
  if (source.kind === "d1" && source._internal?.d1Id) {
    const dbId = source._internal.d1Id;
    let columns: StudioColumnMeta[];
    let pk: string;
    const cachedSchema = tableSchemaCache.get(schemaKey);
    if (cachedSchema && Date.now() < cachedSchema.expires) {
      columns = cachedSchema.columns;
      pk = cachedSchema.pk;
    } else {
      const infoRes = await queryD1ViaCloudflare(dbId, `PRAGMA table_info(${safeTable})`);
      if (!infoRes.rows.length) {
        throw new Error(`在 ${source.label} 中未找到表「${cleanTable}」`);
      }
      columns = infoRes.rows.map((c) => ({
        name: String(c.name || ""),
        type: String(c.type || "TEXT"),
        pk: Number(c.pk || 0) > 0,
        nullable: Number(c.notnull || 0) === 0,
      }));
      pk = columns.find((c) => c.pk)?.name || columns[0]?.name || "";
      tableSchemaCache.set(schemaKey, { expires: Date.now() + SCHEMA_TTL_MS, columns, pk });
    }

    const colNames = columns.map((c) => c.name);
    const orderCol = opts.sort && colNames.includes(opts.sort) ? opts.sort : pk;
    const orderClause = orderCol ? `ORDER BY ${quoteIdent(orderCol)} ${dir}` : "";

    let whereSql = "";
    const params: unknown[] = [];
    if (search && colNames.length) {
      whereSql = `WHERE (${colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) LIKE ?`).join(" OR ")})`;
      const pat = `%${search}%`;
      for (let i = 0; i < colNames.length; i++) params.push(pat);
    }

    try {
      const rowsRes = await queryD1ViaCloudflare(
        dbId,
        `SELECT * FROM ${safeTable} ${whereSql} ${orderClause} LIMIT ? OFFSET ?`,
        [...params, limit + 1, offset]
      );
      let total: number;
      let pageRows: Array<Record<string, unknown>>;
      if (rowsRes.rows.length <= limit && (offset === 0 || rowsRes.rows.length > 0)) {
        total = offset + rowsRes.rows.length;
        pageRows = rowsRes.rows;
      } else {
        pageRows = rowsRes.rows.slice(0, limit);
        const cntRes = await queryD1ViaCloudflare(
          dbId,
          `SELECT COUNT(*) AS c FROM ${safeTable} ${whereSql}`,
          params
        );
        total = Number(cntRes.rows[0]?.c ?? 0);
      }
      return {
        table: cleanTable,
        pk,
        columns,
        total,
        page,
        limit,
        rows: pageRows,
        duration_ms: rowsRes.duration_ms,
      };
    } catch (err) {
      tableSchemaCache.delete(schemaKey);
      throw err;
    }
  }

  // 3. PostgreSQL / 远程 libSQL / D1 REST Profile（复用连接池 + Schema 缓存 + LIMIT+1 省略 COUNT）
  if (source._internal?.profileSpec) {
    const isPg = source.kind === "postgres";
    return await withTimeout(
      withSqlProvider(source._internal.profileSpec, async (provider, ctx) => {
        let columns: StudioColumnMeta[];
        let pk: string;
        const cachedSchema = tableSchemaCache.get(schemaKey);
        if (cachedSchema && Date.now() < cachedSchema.expires) {
          columns = cachedSchema.columns;
          pk = cachedSchema.pk;
        } else if (isPg) {
          const [colQ, pkQ] = await Promise.all([
            provider.execute<{ column_name: string; data_type: string; is_nullable: string }>(
              {
                sql: "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
                params: [{ type: "text", value: cleanTable }],
                operationId: "cockpit.browse.pg.cols",
                readOnly: true,
              },
              ctx
            ),
            provider.execute<{ column_name: string }>(
              {
                sql: "SELECT kcu.column_name FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public' AND tc.table_name = $1",
                params: [{ type: "text", value: cleanTable }],
                operationId: "cockpit.browse.pg.pk",
                readOnly: true,
              },
              ctx
            ),
          ]);
          if (!colQ.rows.length) {
            throw new Error(`在 ${source.label} 中未找到表「${cleanTable}」`);
          }
          const pkSet = new Set(pkQ.rows.map((p) => String(p.column_name)));
          columns = colQ.rows.map((c) => ({
            name: String(c.column_name),
            type: String(c.data_type || "text").toUpperCase(),
            pk: pkSet.has(String(c.column_name)),
            nullable: c.is_nullable !== "NO",
          }));
          pk = columns.find((c) => c.pk)?.name || columns[0]?.name || "";
          tableSchemaCache.set(schemaKey, { expires: Date.now() + SCHEMA_TTL_MS, columns, pk });
        } else {
          const infoQ = await provider.execute<{ name: string; type?: string; notnull?: number; pk?: number }>(
            {
              sql: `PRAGMA table_info(${safeTable})`,
              params: [],
              operationId: "cockpit.browse.sql.cols",
              readOnly: true,
            },
            ctx
          );
          if (!infoQ.rows.length) {
            throw new Error(`在 ${source.label} 中未找到表「${cleanTable}」`);
          }
          columns = infoQ.rows.map((c) => ({
            name: String(c.name || ""),
            type: String(c.type || "TEXT"),
            pk: Number(c.pk || 0) > 0,
            nullable: Number(c.notnull || 0) === 0,
          }));
          pk = columns.find((c) => c.pk)?.name || columns[0]?.name || "";
          tableSchemaCache.set(schemaKey, { expires: Date.now() + SCHEMA_TTL_MS, columns, pk });
        }

        const colNames = columns.map((c) => c.name);
        const orderCol = opts.sort && colNames.includes(opts.sort) ? opts.sort : pk;
        const orderClause = orderCol ? `ORDER BY ${quoteIdent(orderCol)} ${dir}` : "";

        let whereSql = "";
        const params: TypedParameter[] = [];
        if (search && colNames.length) {
          if (isPg) {
            whereSql = `WHERE (${colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) ILIKE $1`).join(" OR ")})`;
            params.push({ type: "text", value: `%${search}%` });
          } else {
            whereSql = `WHERE (${colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) LIKE ?`).join(" OR ")})`;
            const pat = `%${search}%`;
            for (let i = 0; i < colNames.length; i++) params.push({ type: "text", value: pat });
          }
        }
        const limitClause = isPg
          ? `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`
          : "LIMIT ? OFFSET ?";

        try {
          const rowsRes = await provider.execute<Record<string, unknown>>(
            {
              sql: `SELECT * FROM ${safeTable} ${whereSql} ${orderClause} ${limitClause}`,
              params: [...params, { type: "int32", value: limit + 1 }, { type: "int32", value: offset }],
              operationId: "cockpit.browse.rows",
              readOnly: true,
            },
            ctx
          );
          const rawPlus = rowsRes.rows || [];
          let total: number;
          let pageRows: Array<Record<string, unknown>>;
          if (rawPlus.length <= limit && (offset === 0 || rawPlus.length > 0)) {
            total = offset + rawPlus.length;
            pageRows = rawPlus;
          } else {
            pageRows = rawPlus.slice(0, limit);
            const cntRes = await provider.execute<{ c: string | number }>(
              {
                sql: `SELECT COUNT(*) AS c FROM ${safeTable} ${whereSql}`,
                params,
                operationId: "cockpit.browse.count",
                readOnly: true,
              },
              ctx
            );
            total = Number(cntRes.rows[0]?.c ?? 0);
          }
          return {
            table: cleanTable,
            pk,
            columns,
            total,
            page,
            limit,
            rows: pageRows.map(redactRow),
            duration_ms: elapsed(),
          };
        } catch (err) {
          tableSchemaCache.delete(schemaKey);
          throw err;
        }
      }),
      10_000,
      `${source.engine_label} 表浏览`
    );
  }

  throw new Error(`数据源 ${source.label} 不支持按表浏览`);
}

export function validateManualDbSourceInput(raw: Record<string, unknown>): ProjectDbSourceConfig {
  const provider = String(raw.provider || "").trim().toLowerCase();
  if (provider !== "sqlite" && provider !== "postgres" && provider !== "libsql" && provider !== "d1") {
    throw new Error("provider 仅支持 sqlite / postgres / libsql / d1");
  }
  const label = String(raw.label || "").trim() || `${ENGINE_META[provider].engine_label} 数据源`;
  const id =
    String(raw.id || "").trim() ||
    `${provider}-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || Date.now().toString(36)}`;
  const connection = assertSafeConnectionParams(
    (raw.connection && typeof raw.connection === "object"
      ? (raw.connection as Record<string, unknown>)
      : {}) as Record<string, unknown>
  );
  const secret_refs = assertValidSecretRefs(
    raw.secret_refs && typeof raw.secret_refs === "object"
      ? (raw.secret_refs as Record<string, unknown>)
      : undefined
  );

  // 引擎必填校验
  if (provider === "sqlite" && !connection?.filePath && !connection?.file) {
    throw new Error("SQLite 数据源需要填写 connection.filePath（本机数据库文件路径）");
  }
  if (provider === "postgres" && !secret_refs?.connectionString && !secret_refs?.dsn) {
    throw new Error("PostgreSQL 数据源需要填写 secret_refs.connectionString（必须为 env:XXX 引用，严禁明文密码）");
  }
  if (provider === "libsql" && !connection?.url) {
    throw new Error("libSQL 数据源需要填写 connection.url（远程 http/https/libsql/ws/wss 地址）");
  }
  if (provider === "d1" && (!connection?.accountId || !connection?.databaseId || !secret_refs?.apiToken)) {
    throw new Error("D1 REST 数据源需要填写 connection.accountId、connection.databaseId 与 secret_refs.apiToken (env:XXX)");
  }

  return {
    id,
    label,
    provider,
    transport: raw.transport ? String(raw.transport).trim() : provider === "d1" ? "d1-rest" : undefined,
    dataset_id: raw.dataset_id ? String(raw.dataset_id).trim() : undefined,
    connection: connection ? { ...connection } : undefined,
    secret_refs: secret_refs ? { ...secret_refs } : undefined,
  };
}

export async function compareProjectSources(
  project: ProjectProfile,
  opts: { forceRefresh?: boolean } = {}
): Promise<{
  sources: Array<{
    id: string;
    label: string;
    kind: StudioSourceKind;
    engine_label: string;
    status: StudioDataSource["status"];
    status_text: string;
    table_count: number;
    total_rows: number | null;
    latency_ms: number | null;
  }>;
  tables: Array<{
    name: string;
    label: string;
    counts: Record<string, number | null>;
    consistent: boolean | null;
  }>;
}> {
  const sqlSources = resolveProjectDataSources(project).filter((s) => s.category === "sql");
  const inspected = await Promise.all(sqlSources.map((s) => inspectDataSource(project, s, opts)));
  const tableDocs = project.schema_docs?.tables || {};

  const tableNameSet = new Set<string>();
  for (const name of Object.keys(tableDocs)) tableNameSet.add(name);
  for (const src of inspected) {
    for (const t of src.tables) tableNameSet.add(t.name);
  }

  const summaries = inspected.map((src) => {
    const knownRows = src.tables.filter((t) => typeof t.row_count === "number" && t.row_count >= 0);
    const totalRows =
      src.status === "online" || knownRows.length
        ? knownRows.reduce((acc, t) => acc + (t.row_count || 0), 0)
        : null;
    return {
      id: src.id,
      label: src.label,
      kind: src.kind,
      engine_label: src.engine_label,
      status: src.status,
      status_text: src.status_text,
      table_count: src.tables.length,
      total_rows: totalRows,
      latency_ms: src.latency_ms ?? null,
    };
  });

  const tables = [...tableNameSet]
    .sort()
    .map((name) => {
      const counts: Record<string, number | null> = {};
      const observed: number[] = [];
      for (const src of inspected) {
        const found = src.tables.find((t) => t.name === name);
        const val =
          src.status === "online"
            ? found && typeof found.row_count === "number" && found.row_count >= 0
              ? found.row_count
              : 0
            : null;
        counts[src.id] = val;
        if (val !== null) observed.push(val);
      }
      const consistent =
        observed.length >= 2 ? observed.every((v) => v === observed[0]) : null;
      return {
        name,
        label: tableDocs[name]?.label || name,
        counts,
        consistent,
      };
    });

  return { sources: summaries, tables };
}
