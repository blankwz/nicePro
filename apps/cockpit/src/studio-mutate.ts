import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DefaultSecretResolver } from "@nicepro/config";
import {
  type ExecutionContext,
  type LogicalType,
  type SqlProvider,
  type TypedParameter,
} from "@nicepro/core";
import { createSqlProviderFromProfile, type ProfileConnectionSpec } from "@nicepro/provider-factory";
import { cfFetch } from "./cf.js";
import { appendSyncHistory, type ProjectProfile } from "./store.js";
import {
  inspectDataSource,
  invalidateStudioCaches,
  quoteIdent,
  resolveProjectDataSources,
  type StudioColumnMeta,
  type StudioDataSource,
} from "./studio-engines.js";

const REDACTED_SENTINEL = "[已脱敏]";

export interface RowMutationResult {
  ok: true;
  dry_run: boolean;
  action: "insert" | "update" | "delete";
  source_id: string;
  engine_label: string;
  dialect: "sqlite-family" | "postgres";
  table: string;
  sql: string;
  params_count: number;
  affected_rows: number;
  duration_ms: number;
}

function makeMutateCtx(appId: string, profileId: string): ExecutionContext {
  const controller = new AbortController();
  return {
    appId: appId || "nicepro-cockpit",
    profileId,
    profileRevision: "cockpit-row-mutate",
    requestId: `mut-${Date.now().toString(36)}`,
    principal: { id: "cockpit-operator", scopes: ["nicepro.admin", "read", "write"] },
    signal: controller.signal,
  };
}

function assertWritableSqlSource(project: ProjectProfile, sourceId: string): StudioDataSource {
  const all = resolveProjectDataSources(project);
  const src = all.find((s) => s.id === sourceId);
  if (!src) throw new Error(`数据源不存在：${sourceId}`);
  if (src.category !== "sql") {
    throw new Error(`「${src.label}」是 HTTP API 数据源，不支持直连 SQL 行写入`);
  }
  if (src.status === "binding_only") {
    throw new Error(`「${src.label}」仅支持 Workers Binding，本地 Node 无法直接写入`);
  }
  if (src.status === "needs_env") {
    throw new Error(`「${src.label}」${src.status_text}，请先配置环境变量`);
  }
  if (src.status === "uninitialized") {
    throw new Error(`「${src.label}」尚未初始化`);
  }
  return src;
}

async function resolveTableMeta(
  project: ProjectProfile,
  src: StudioDataSource,
  tableName: string
): Promise<{ columns: StudioColumnMeta[]; pkCols: string[]; colMap: Map<string, StudioColumnMeta> }> {
  const inspected = await inspectDataSource(project, src);
  const tbl = inspected.tables.find((t) => t.name === tableName);
  if (!tbl || !tbl.columns?.length) {
    throw new Error(`在「${src.label}」中未找到表「${tableName}」或无法读取列定义`);
  }
  const columns = tbl.columns;
  const pkCols = columns.filter((c) => c.pk).map((c) => c.name);
  const colMap = new Map(columns.map((c) => [c.name, c]));
  return { columns, pkCols, colMap };
}

function inferLogicalType(col: StudioColumnMeta | undefined, value: unknown): LogicalType {
  const t = (col?.type || "").toUpperCase();
  if (/BOOL/.test(t)) return "boolean";
  if (/JSON/.test(t)) return "json";
  if (/BIGINT|INT8/.test(t)) return "int64";
  if (/INT/.test(t)) return typeof value === "number" && Math.abs(value) > 2_147_483_647 ? "int64" : "int32";
  if (/(REAL|FLOA|DOUB|NUM|DEC)/.test(t)) return "decimal";
  return "text";
}

function coerceScalarForCol(col: StudioColumnMeta | undefined, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const t = (col?.type || "").toUpperCase();
    // 对整数/浮点列，空字符串按 NULL 处理（若允许空）
    if (raw === "" && col?.nullable !== false && /(INT|REAL|FLOA|DOUB|NUM|DEC|BOOL)/.test(t)) {
      return null;
    }
    if (/INT/.test(t) && /^-?\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      if (Number.isSafeInteger(n)) return n;
    }
    if (/(REAL|FLOA|DOUB|NUM|DEC)/.test(t) && /^-?\d+(\.\d+)?$/.test(raw.trim())) {
      const n = Number(raw.trim());
      if (Number.isFinite(n)) return n;
    }
    if (/BOOL/.test(t)) {
      const low = raw.trim().toLowerCase();
      if (low === "true" || low === "1") return true;
      if (low === "false" || low === "0") return false;
    }
  }
  return raw;
}

function toSqliteInput(val: unknown): SQLInputValue {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number" || typeof val === "string" || typeof val === "bigint") return val;
  if (val instanceof Uint8Array) return val;
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function toD1Param(val: unknown): string | number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") return val.toString();
  if (typeof val === "string") return val;
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function toTypedParam(col: StudioColumnMeta | undefined, val: unknown): TypedParameter {
  const lt = inferLogicalType(col, val);
  if (val === null || val === undefined) return { type: lt, value: null };
  if (lt === "boolean") {
    const b =
      typeof val === "boolean"
        ? val
        : typeof val === "number"
        ? val !== 0
        : String(val).toLowerCase() === "true" || String(val) === "1";
    return { type: "boolean", value: b };
  }
  if (lt === "json") {
    if (typeof val === "string") {
      try {
        return { type: "json", value: JSON.parse(val) };
      } catch {
        return { type: "text", value: val };
      }
    }
    return { type: "json", value: val };
  }
  if (lt === "int32" || lt === "int64" || lt === "decimal") {
    const n = Number(val);
    if (!Number.isNaN(n)) return { type: lt, value: n };
    return { type: "text", value: String(val) };
  }
  if (typeof val === "object") return { type: "text", value: JSON.stringify(val) };
  return { type: "text", value: String(val) };
}

async function execMutationStatement(options: {
  src: StudioDataSource;
  sql: string;
  colValues: Array<{ col: StudioColumnMeta | undefined; value: unknown }>;
  operationId: string;
}): Promise<number> {
  const { src, sql, colValues, operationId } = options;

  if (src.kind === "sqlite") {
    const dbPath = src._internal?.sqlitePath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new Error(`本地 SQLite 文件不存在：${dbPath || src.target_summary}`);
    }
    const resolved = path.resolve(dbPath);
    // 写前释放只读连接池，避免 Windows 文件锁或陈旧 mtime
    invalidateStudioCaches();
    const db = new DatabaseSync(resolved);
    try {
      const info = db.prepare(sql).run(...colValues.map((cv) => toSqliteInput(cv.value)));
      return Number(info.changes ?? 0);
    } finally {
      db.close();
    }
  }

  if (src.kind === "d1" && src._internal?.d1Id) {
    const res = await cfFetch<Array<{ meta?: { changes?: number } }>>(
      `/accounts/{account_id}/d1/database/${encodeURIComponent(src._internal.d1Id)}/query`,
      {
        method: "POST",
        body: JSON.stringify({ sql, params: colValues.map((cv) => toD1Param(cv.value)) }),
      }
    );
    return Number(res?.[0]?.meta?.changes ?? 1);
  }

  if (src._internal?.profileSpec) {
    const spec: ProfileConnectionSpec = src._internal.profileSpec;
    const resolver = new DefaultSecretResolver({ env: process.env });
    const provider: SqlProvider = await createSqlProviderFromProfile(spec, resolver);
    const ctx = makeMutateCtx(spec.appId || "nicepro-cockpit", spec.id);
    try {
      const res = await provider.execute(
        {
          sql,
          params: colValues.map((cv) => toTypedParam(cv.col, cv.value)),
          operationId,
          readOnly: false,
        },
        ctx
      );
      return Number(res.affectedRows ?? 0);
    } finally {
      await provider.close().catch(() => undefined);
    }
  }

  throw new Error(`数据源「${src.label}」不支持行写入`);
}

function recordRowAudit(
  project: ProjectProfile,
  src: StudioDataSource,
  action: "insert" | "update" | "delete",
  table: string,
  affected: number,
  durationMs: number
): void {
  try {
    appendSyncHistory({
      kind: "studio_row_write",
      target: `${src.label} · ${table}`,
      status: "ok",
      summary: `${action.toUpperCase()} · 影响 ${affected} 行`,
      detail: { project_id: project.id, source_id: src.id, table, action, affected_rows: affected },
      duration_ms: Math.round(durationMs),
    });
  } catch {
    // 审计失败不阻塞主响应
  }
}

export async function insertRowOnSource(
  project: ProjectProfile,
  opts: { source_id: string; table: string; values: Record<string, unknown>; dry_run?: boolean }
): Promise<RowMutationResult> {
  const t0 = performance.now();
  const src = assertWritableSqlSource(project, opts.source_id);
  const tableName = String(opts.table || "").trim();
  if (!tableName) throw new Error("缺少表名");
  const { colMap } = await resolveTableMeta(project, src, tableName);

  const entries = Object.entries(opts.values || {}).filter(
    ([, v]) => v !== undefined && v !== REDACTED_SENTINEL
  );
  if (!entries.length) throw new Error("至少填写一个字段值才能新增记录");

  const isPg = src.dialect === "postgres";
  const cols: string[] = [];
  const colValues: Array<{ col: StudioColumnMeta | undefined; value: unknown }> = [];
  const placeholders: string[] = [];

  for (const [colName, rawVal] of entries) {
    const meta = colMap.get(colName);
    if (!meta) throw new Error(`表「${tableName}」不存在列「${colName}」`);
    const coerced = coerceScalarForCol(meta, rawVal);
    // 自增主键若留空字符串则跳过让数据库自动生成
    if (meta.pk && rawVal === "" && /INT/i.test(meta.type || "")) continue;
    cols.push(colName);
    colValues.push({ col: meta, value: coerced });
    placeholders.push(isPg ? `$${colValues.length}` : "?");
  }

  if (!cols.length) throw new Error("没有可插入的有效列");

  const sql = `INSERT INTO ${quoteIdent(tableName)} (${cols.map(quoteIdent).join(", ")}) VALUES (${placeholders.join(", ")})`;
  if (opts.dry_run) {
    return {
      ok: true,
      dry_run: true,
      action: "insert",
      source_id: src.id,
      engine_label: src.engine_label,
      dialect: isPg ? "postgres" : "sqlite-family",
      table: tableName,
      sql,
      params_count: colValues.length,
      affected_rows: 0,
      duration_ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const affected = await execMutationStatement({
    src,
    sql,
    colValues,
    operationId: "cockpit.row.insert",
  });
  invalidateStudioCaches(project.id);
  const dur = Number((performance.now() - t0).toFixed(2));
  recordRowAudit(project, src, "insert", tableName, affected, dur);
  return {
    ok: true,
    dry_run: false,
    action: "insert",
    source_id: src.id,
    engine_label: src.engine_label,
    dialect: isPg ? "postgres" : "sqlite-family",
    table: tableName,
    sql,
    params_count: colValues.length,
    affected_rows: affected,
    duration_ms: dur,
  };
}

export async function updateRowOnSource(
  project: ProjectProfile,
  opts: {
    source_id: string;
    table: string;
    pk: Record<string, unknown>;
    changes: Record<string, unknown>;
    dry_run?: boolean;
  }
): Promise<RowMutationResult> {
  const t0 = performance.now();
  const src = assertWritableSqlSource(project, opts.source_id);
  const tableName = String(opts.table || "").trim();
  if (!tableName) throw new Error("缺少表名");
  const { pkCols, colMap } = await resolveTableMeta(project, src, tableName);

  if (!pkCols.length) {
    throw new Error(`表「${tableName}」没有主键，拒绝单行更新以防误改多行`);
  }
  const pkObj = opts.pk || {};
  for (const pkCol of pkCols) {
    if (!(pkCol in pkObj) || pkObj[pkCol] === undefined || pkObj[pkCol] === null) {
      throw new Error(`缺少主键「${pkCol}」的值，无法唯一定位记录`);
    }
  }

  const isPg = src.dialect === "postgres";
  const setClauses: string[] = [];
  const colValues: Array<{ col: StudioColumnMeta | undefined; value: unknown }> = [];

  for (const [colName, rawVal] of Object.entries(opts.changes || {})) {
    // 绝不把前端脱敏占位符 "[已脱敏]" 写回数据库
    if (rawVal === REDACTED_SENTINEL || rawVal === undefined) continue;
    const meta = colMap.get(colName);
    if (!meta) throw new Error(`表「${tableName}」不存在列「${colName}」`);
    if (meta.pk) continue; // 不通过单行编辑修改主键
    const coerced = coerceScalarForCol(meta, rawVal);
    colValues.push({ col: meta, value: coerced });
    setClauses.push(`${quoteIdent(colName)} = ${isPg ? `$${colValues.length}` : "?"}`);
  }

  if (!setClauses.length) {
    throw new Error("没有可保存的有效修改字段（主键与未改动的脱敏字段已自动跳过）");
  }

  const whereClauses: string[] = [];
  for (const pkCol of pkCols) {
    const meta = colMap.get(pkCol);
    colValues.push({ col: meta, value: coerceScalarForCol(meta, pkObj[pkCol]) });
    whereClauses.push(`${quoteIdent(pkCol)} = ${isPg ? `$${colValues.length}` : "?"}`);
  }

  const sql = `UPDATE ${quoteIdent(tableName)} SET ${setClauses.join(", ")} WHERE ${whereClauses.join(" AND ")}`;
  if (opts.dry_run) {
    return {
      ok: true,
      dry_run: true,
      action: "update",
      source_id: src.id,
      engine_label: src.engine_label,
      dialect: isPg ? "postgres" : "sqlite-family",
      table: tableName,
      sql,
      params_count: colValues.length,
      affected_rows: 0,
      duration_ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const affected = await execMutationStatement({
    src,
    sql,
    colValues,
    operationId: "cockpit.row.update",
  });
  invalidateStudioCaches(project.id);
  const dur = Number((performance.now() - t0).toFixed(2));
  recordRowAudit(project, src, "update", tableName, affected, dur);
  return {
    ok: true,
    dry_run: false,
    action: "update",
    source_id: src.id,
    engine_label: src.engine_label,
    dialect: isPg ? "postgres" : "sqlite-family",
    table: tableName,
    sql,
    params_count: colValues.length,
    affected_rows: affected,
    duration_ms: dur,
  };
}

export async function deleteRowOnSource(
  project: ProjectProfile,
  opts: {
    source_id: string;
    table: string;
    pk: Record<string, unknown>;
    confirm?: boolean;
    dry_run?: boolean;
  }
): Promise<RowMutationResult> {
  const t0 = performance.now();
  const src = assertWritableSqlSource(project, opts.source_id);
  const tableName = String(opts.table || "").trim();
  if (!tableName) throw new Error("缺少表名");
  const { pkCols, colMap } = await resolveTableMeta(project, src, tableName);

  if (!pkCols.length) {
    throw new Error(`表「${tableName}」没有主键，拒绝单行删除以防误删整表`);
  }
  if (!opts.dry_run && !opts.confirm) {
    throw new Error("删除记录必须经过明确确认（confirm: true）");
  }

  const pkObj = opts.pk || {};
  const isPg = src.dialect === "postgres";
  const whereClauses: string[] = [];
  const colValues: Array<{ col: StudioColumnMeta | undefined; value: unknown }> = [];

  for (const pkCol of pkCols) {
    if (!(pkCol in pkObj) || pkObj[pkCol] === undefined || pkObj[pkCol] === null) {
      throw new Error(`缺少主键「${pkCol}」的值，无法唯一定位记录`);
    }
    const meta = colMap.get(pkCol);
    colValues.push({ col: meta, value: coerceScalarForCol(meta, pkObj[pkCol]) });
    whereClauses.push(`${quoteIdent(pkCol)} = ${isPg ? `$${colValues.length}` : "?"}`);
  }

  const sql = `DELETE FROM ${quoteIdent(tableName)} WHERE ${whereClauses.join(" AND ")}`;
  if (opts.dry_run) {
    return {
      ok: true,
      dry_run: true,
      action: "delete",
      source_id: src.id,
      engine_label: src.engine_label,
      dialect: isPg ? "postgres" : "sqlite-family",
      table: tableName,
      sql,
      params_count: colValues.length,
      affected_rows: 0,
      duration_ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  const affected = await execMutationStatement({
    src,
    sql,
    colValues,
    operationId: "cockpit.row.delete",
  });
  invalidateStudioCaches(project.id);
  const dur = Number((performance.now() - t0).toFixed(2));
  recordRowAudit(project, src, "delete", tableName, affected, dur);
  return {
    ok: true,
    dry_run: false,
    action: "delete",
    source_id: src.id,
    engine_label: src.engine_label,
    dialect: isPg ? "postgres" : "sqlite-family",
    table: tableName,
    sql,
    params_count: colValues.length,
    affected_rows: affected,
    duration_ms: dur,
  };
}
