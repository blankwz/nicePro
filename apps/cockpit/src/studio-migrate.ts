import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DefaultSecretResolver } from "@nicepro/config";
import {
  redactString,
  type BoundStatement,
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
  type PublicStudioDataSource,
  type StudioColumnMeta,
  type StudioDataSource,
} from "./studio-engines.js";

export type MigrationMode = "upsert" | "replace";

export interface MigrationTablePlan {
  table: string;
  label: string;
  source_rows: number;
  target_rows: number | null;
  delta: number | null;
  target_exists: boolean;
  common_columns: string[];
  source_only_columns: string[];
  target_only_columns: string[];
  pk_columns: string[];
  status: "ready" | "will_create" | "missing_target_table" | "no_pk_for_upsert" | "no_common_columns";
  status_text: string;
  can_migrate: boolean;
  default_selected: boolean;
}

export interface MigrationPlanResponse {
  source: { id: string; label: string; kind: string; engine_label: string; status: string };
  target: { id: string; label: string; kind: string; engine_label: string; status: string };
  mode: MigrationMode;
  create_missing_tables: boolean;
  tables: MigrationTablePlan[];
  warnings: string[];
  total_source_rows: number;
  total_target_rows: number;
  estimated_rows_to_copy: number;
  migratable_tables: number;
  can_execute: boolean;
}

export interface MigrationTableExecResult {
  table: string;
  label: string;
  status: "ok" | "skipped" | "error";
  created_table: boolean;
  source_before: number;
  target_before: number | null;
  rows_written: number;
  source_after: number;
  target_after: number | null;
  parity_ok: boolean;
  duration_ms: number;
  error?: string;
}

export interface MigrationExecuteResponse {
  ok: boolean;
  source_id: string;
  target_id: string;
  source_label: string;
  target_label: string;
  mode: MigrationMode;
  total_tables_migrated: number;
  total_rows_written: number;
  overall_parity_ok: boolean;
  duration_ms: number;
  tables: MigrationTableExecResult[];
}

function makeMigrationCtx(appId: string, profileId: string): ExecutionContext {
  const controller = new AbortController();
  return {
    appId: appId || "nicepro-cockpit",
    profileId,
    profileRevision: "cockpit-migration",
    requestId: `mig-${Date.now().toString(36)}`,
    principal: { id: "cockpit-operator", scopes: ["nicepro.admin", "read", "write"] },
    signal: controller.signal,
  };
}

function assertSqlSourceReady(src: StudioDataSource | undefined, roleLabel: string): StudioDataSource {
  if (!src) throw new Error(`未找到${roleLabel}数据源`);
  if (src.category !== "sql") {
    throw new Error(`${roleLabel}「${src.label}」是 HTTP API 数据源，不支持底层跨库全表迁移`);
  }
  if (src.status === "binding_only") {
    throw new Error(`${roleLabel}「${src.label}」仅支持 Workers Binding，本地 Node 无法直接迁移`);
  }
  if (src.status === "needs_env") {
    throw new Error(`${roleLabel}「${src.label}」${src.status_text}，请先配置环境变量`);
  }
  return src;
}

function mapColTypeForDialect(rawType: string | undefined, dialect: "sqlite-family" | "postgres"): string {
  const t = (rawType || "TEXT").trim().toUpperCase();
  if (dialect === "postgres") {
    if (/(INT|SERIAL)/.test(t)) return "BIGINT";
    if (/(REAL|FLOA|DOUB|NUM|DEC)/.test(t)) return "DOUBLE PRECISION";
    if (/(BLOB|BYTEA|BIN)/.test(t)) return "BYTEA";
    if (/BOOL/.test(t)) return "BOOLEAN";
    if (/JSON/.test(t)) return "JSONB";
    return "TEXT";
  }
  if (/(INT|SERIAL)/.test(t)) return "INTEGER";
  if (/(REAL|FLOA|DOUB|NUM|DEC)/.test(t)) return "REAL";
  if (/(BLOB|BYTEA|BIN)/.test(t)) return "BLOB";
  return "TEXT";
}

function compileCreateTableDdl(
  tableName: string,
  sourceCols: StudioColumnMeta[],
  targetDialect: "sqlite-family" | "postgres"
): string {
  const pkCols = sourceCols.filter((c) => c.pk).map((c) => c.name);
  const colDefs = sourceCols.map((c) => {
    const mapped = mapColTypeForDialect(c.type, targetDialect);
    const notNull = c.nullable === false || c.pk ? " NOT NULL" : "";
    return `${quoteIdent(c.name)} ${mapped}${notNull}`;
  });
  if (pkCols.length > 0) {
    colDefs.push(`PRIMARY KEY (${pkCols.map(quoteIdent).join(", ")})`);
  }
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(tableName)} (${colDefs.join(", ")})`;
}

function inferLogicalType(rawType: string | undefined, value: unknown): LogicalType {
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return "bytes";
  const t = (rawType || "").toUpperCase();
  if (/BOOL/.test(t)) return "boolean";
  if (/JSON/.test(t)) return "json";
  if (/BIGINT|INT8/.test(t)) return "int64";
  if (/INT/.test(t)) return typeof value === "number" && Math.abs(value) > 2_147_483_647 ? "int64" : "int32";
  if (/(REAL|FLOA|DOUB|NUM|DEC)/.test(t)) return "decimal";
  return "text";
}

function normalizeValueForSqlite(val: unknown): SQLInputValue {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number" || typeof val === "string" || typeof val === "bigint") return val;
  if (val instanceof Uint8Array) return val;
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function normalizeValueForD1(val: unknown): string | number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") return val.toString();
  if (typeof val === "string") return val;
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function normalizeValueForTypedParam(rawType: string | undefined, val: unknown): TypedParameter {
  const lt = inferLogicalType(rawType, val);
  if (val === null || val === undefined) {
    return { type: lt, value: null };
  }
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
    const num = Number(val);
    if (!Number.isNaN(num)) {
      return { type: lt, value: num };
    }
    return { type: "text", value: String(val) };
  }
  if (typeof val === "object") {
    return { type: "text", value: JSON.stringify(val) };
  }
  return { type: "text", value: String(val) };
}

function buildUpsertSuffix(cols: string[], pkCols: string[]): string {
  if (!pkCols.length) return "";
  const pkSet = new Set(pkCols);
  const nonPkCols = cols.filter((c) => !pkSet.has(c));
  const conflictTarget = pkCols.map(quoteIdent).join(", ");
  if (!nonPkCols.length) {
    return ` ON CONFLICT (${conflictTarget}) DO NOTHING`;
  }
  const updates = nonPkCols.map((c) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`).join(", ");
  return ` ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updates}`;
}

async function cfD1ExecRaw(dbId: string, sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  const res = await cfFetch<Array<{ results?: Array<Record<string, unknown>> }>>(
    `/accounts/{account_id}/d1/database/${encodeURIComponent(dbId)}/query`,
    { method: "POST", body: JSON.stringify({ sql, params }) }
  );
  return Array.isArray(res) && res[0]?.results ? res[0].results : [];
}

async function withFreshProvider<T>(
  spec: ProfileConnectionSpec,
  fn: (provider: SqlProvider, ctx: ExecutionContext) => Promise<T>
): Promise<T> {
  const resolver = new DefaultSecretResolver({ env: process.env });
  const provider = await createSqlProviderFromProfile(spec, resolver);
  const ctx = makeMigrationCtx(spec.appId || "nicepro-cockpit", spec.id);
  try {
    return await fn(provider, ctx);
  } finally {
    await provider.close().catch(() => undefined);
  }
}

/**
 * 读取源表全部原始数据（不做前端展示脱敏，确保迁移完整保真；仅在服务端内存中流转，严禁打印日志）。
 */
async function readAllRawRowsFromSource(
  source: StudioDataSource,
  tableName: string,
  pkCols: string[]
): Promise<Array<Record<string, unknown>>> {
  const safeTable = quoteIdent(tableName);
  const orderClause = pkCols.length ? `ORDER BY ${pkCols.map(quoteIdent).join(", ")} ASC` : "";

  if (source.kind === "sqlite") {
    const dbPath = source._internal?.sqlitePath;
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new Error(`源 SQLite 文件不存在：${dbPath || source.target_summary}`);
    }
    const db = new DatabaseSync(path.resolve(dbPath), { readOnly: true });
    try {
      return db.prepare(`SELECT * FROM ${safeTable} ${orderClause}`).all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  if (source.kind === "d1" && source._internal?.d1Id) {
    const dbId = source._internal.d1Id;
    const all: Array<Record<string, unknown>> = [];
    const PAGE = 500;
    for (let offset = 0; ; offset += PAGE) {
      const batch = await cfD1ExecRaw(
        dbId,
        `SELECT * FROM ${safeTable} ${orderClause} LIMIT ? OFFSET ?`,
        [PAGE, offset]
      );
      all.push(...batch);
      if (batch.length < PAGE) break;
    }
    return all;
  }

  if (source._internal?.profileSpec) {
    const isPg = source.kind === "postgres";
    return await withFreshProvider(source._internal.profileSpec, async (provider, ctx) => {
      const all: Array<Record<string, unknown>> = [];
      const PAGE = 500;
      for (let offset = 0; ; offset += PAGE) {
        const sql = isPg
          ? `SELECT * FROM ${safeTable} ${orderClause} LIMIT $1 OFFSET $2`
          : `SELECT * FROM ${safeTable} ${orderClause} LIMIT ? OFFSET ?`;
        const res = await provider.execute<Record<string, unknown>>(
          {
            sql,
            params: [
              { type: "int32", value: PAGE },
              { type: "int32", value: offset },
            ],
            operationId: "cockpit.migrate.read",
            readOnly: true,
          },
          ctx
        );
        const rows = res.rows || [];
        all.push(...rows);
        if (rows.length < PAGE) break;
      }
      return all;
    });
  }

  throw new Error(`源数据库 ${source.label} 不支持读取全表数据`);
}

/**
 * 将原始行写入目标数据库（按引擎原生方言参数化写入，严禁字符串拼接值或跨库正则替换）。
 */
async function writeRowsToTarget(options: {
  target: StudioDataSource;
  tableName: string;
  columns: string[];
  targetColumnMeta: Map<string, StudioColumnMeta>;
  pkCols: string[];
  rows: Array<Record<string, unknown>>;
  mode: MigrationMode;
  createTableDdl?: string;
}): Promise<number> {
  const { target, tableName, columns, targetColumnMeta, pkCols, rows, mode, createTableDdl } = options;
  const safeTable = quoteIdent(tableName);
  const colSql = columns.map(quoteIdent).join(", ");
  const upsertSuffix = mode === "upsert" ? buildUpsertSuffix(columns, pkCols) : "";

  // 1. 本地 SQLite（原子事务写入，写入前先释放只读连接池句柄）
  if (target.kind === "sqlite") {
    const dbPath = target._internal?.sqlitePath;
    if (!dbPath) throw new Error("目标 SQLite 未配置本地文件路径");
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    invalidateStudioCaches();

    const db = new DatabaseSync(resolved);
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        if (createTableDdl) {
          db.exec(createTableDdl);
        }
        if (mode === "replace") {
          db.exec(`DELETE FROM ${safeTable}`);
        }
        if (rows.length > 0 && columns.length > 0) {
          const placeholders = `(${columns.map(() => "?").join(", ")})`;
          const insertSql = `INSERT INTO ${safeTable} (${colSql}) VALUES ${placeholders}${upsertSuffix}`;
          const stmt = db.prepare(insertSql);
          for (const row of rows) {
            const vals = columns.map((c) => normalizeValueForSqlite(row[c]));
            stmt.run(...vals);
          }
        }
        db.exec("COMMIT;");
        return rows.length;
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    } finally {
      db.close();
    }
  }

  // 2. Cloudflare D1（遵循 D1 每次最多 100 绑定参数限制，不伪造交互式事务）
  if (target.kind === "d1" && target._internal?.d1Id) {
    const dbId = target._internal.d1Id;
    if (createTableDdl) {
      await cfD1ExecRaw(dbId, createTableDdl);
    }
    if (mode === "replace") {
      await cfD1ExecRaw(dbId, `DELETE FROM ${safeTable}`);
    }
    if (rows.length > 0 && columns.length > 0) {
      const rowsPerStmt = Math.max(1, Math.min(50, Math.floor(90 / columns.length)));
      const singleRowPh = `(${columns.map(() => "?").join(", ")})`;
      for (let i = 0; i < rows.length; i += rowsPerStmt) {
        const chunk = rows.slice(i, i + rowsPerStmt);
        const valuesClause = chunk.map(() => singleRowPh).join(", ");
        const params = chunk.flatMap((row) => columns.map((c) => normalizeValueForD1(row[c])));
        await cfD1ExecRaw(dbId, `INSERT INTO ${safeTable} (${colSql}) VALUES ${valuesClause}${upsertSuffix}`, params);
      }
    }
    return rows.length;
  }

  // 3. PostgreSQL / 远程 libSQL / D1 REST Profile（使用 SqlProvider.atomicBatch）
  if (target._internal?.profileSpec) {
    const isPg = target.kind === "postgres";
    return await withFreshProvider(target._internal.profileSpec, async (provider, ctx) => {
      if (createTableDdl) {
        await provider.execute(
          { sql: createTableDdl, params: [], operationId: "cockpit.migrate.ddl", readOnly: false },
          ctx
        );
      }

      const statements: BoundStatement[] = [];
      if (mode === "replace") {
        statements.push({
          sql: `DELETE FROM ${safeTable}`,
          params: [],
          operationId: "cockpit.migrate.clear",
          readOnly: false,
        });
      }

      if (rows.length > 0 && columns.length > 0) {
        const rowsPerStmt = isPg
          ? Math.max(1, Math.min(100, Math.floor(1000 / columns.length)))
          : Math.max(1, Math.min(40, Math.floor(80 / columns.length)));

        for (let i = 0; i < rows.length; i += rowsPerStmt) {
          const chunk = rows.slice(i, i + rowsPerStmt);
          const params: TypedParameter[] = [];
          const rowPlaceholders: string[] = [];
          let paramIdx = 1;

          for (const row of chunk) {
            const phs: string[] = [];
            for (const c of columns) {
              const colMeta = targetColumnMeta.get(c);
              params.push(normalizeValueForTypedParam(colMeta?.type, row[c]));
              phs.push(isPg ? `$${paramIdx++}` : "?");
            }
            rowPlaceholders.push(`(${phs.join(", ")})`);
          }

          statements.push({
            sql: `INSERT INTO ${safeTable} (${colSql}) VALUES ${rowPlaceholders.join(", ")}${upsertSuffix}`,
            params,
            operationId: "cockpit.migrate.write",
            readOnly: false,
          });
        }
      }

      if (statements.length > 0) {
        if (isPg) {
          // PostgreSQL 在单次 atomicBatch（单连接事务）中执行，保证原子性
          await provider.atomicBatch(statements, ctx);
        } else {
          // libSQL / D1 REST 分片批执行，避免单次 HTTP 载荷过大
          const BATCH_CHUNK = 20;
          for (let i = 0; i < statements.length; i += BATCH_CHUNK) {
            await provider.atomicBatch(statements.slice(i, i + BATCH_CHUNK), ctx);
          }
        }
      }
      return rows.length;
    });
  }

  throw new Error(`目标数据库 ${target.label} 不支持写入`);
}

function buildTablePlans(
  project: ProjectProfile,
  srcInspected: PublicStudioDataSource,
  tgtInspected: PublicStudioDataSource,
  mode: MigrationMode,
  createMissingTables: boolean,
  filterTables?: string[]
): { tables: MigrationTablePlan[]; warnings: string[] } {
  const tableDocs = project.schema_docs?.tables || {};
  const tgtMap = new Map(tgtInspected.tables.map((t) => [t.name, t]));
  const filterSet = filterTables && filterTables.length ? new Set(filterTables) : null;
  const warnings: string[] = [];

  if (mode === "replace") {
    warnings.push(`「清空覆盖」模式会先 DELETE 清空目标库「${tgtInspected.label}」所选表中的现有数据，再全量写入源库数据。`);
  }

  const plans: MigrationTablePlan[] = [];
  for (const st of srcInspected.tables) {
    if (filterSet && !filterSet.has(st.name)) continue;
    const srcCols = st.columns || [];
    const srcColNames = srcCols.map((c) => c.name);
    const tt = tgtMap.get(st.name);
    const sourceRows = typeof st.row_count === "number" && st.row_count >= 0 ? st.row_count : 0;
    const targetRows = tt && typeof tt.row_count === "number" && tt.row_count >= 0 ? tt.row_count : null;
    const delta = targetRows !== null ? sourceRows - targetRows : sourceRows;

    if (!tt) {
      const pkCols = srcCols.filter((c) => c.pk).map((c) => c.name);
      const canCreate = createMissingTables && srcCols.length > 0;
      const canUpsert = mode === "replace" || pkCols.length > 0;
      const canMigrate = canCreate && canUpsert;
      let status: MigrationTablePlan["status"] = "missing_target_table";
      let statusText = "目标库缺少此表";
      if (canCreate && !canUpsert) {
        status = "no_pk_for_upsert";
        statusText = "无主键，仅支持清空覆盖模式";
      } else if (canCreate) {
        status = "will_create";
        statusText = "将自动建表并写入";
      }
      plans.push({
        table: st.name,
        label: tableDocs[st.name]?.label || st.label || st.name,
        source_rows: sourceRows,
        target_rows: null,
        delta,
        target_exists: false,
        common_columns: srcColNames,
        source_only_columns: [],
        target_only_columns: [],
        pk_columns: pkCols,
        status,
        status_text: statusText,
        can_migrate: canMigrate,
        default_selected: canMigrate,
      });
      continue;
    }

    const tgtCols = tt.columns || [];
    const tgtColSet = new Set(tgtCols.map((c) => c.name));
    const srcColSet = new Set(srcColNames);
    const commonCols = srcColNames.filter((c) => tgtColSet.has(c));
    const sourceOnly = srcColNames.filter((c) => !tgtColSet.has(c));
    const targetOnly = tgtCols.map((c) => c.name).filter((c) => !srcColSet.has(c));
    const pkCols = tgtCols
      .filter((c) => c.pk && commonCols.includes(c.name))
      .map((c) => c.name);

    let status: MigrationTablePlan["status"] = "ready";
    let statusText = targetRows === sourceRows ? "行数已一致（可重同步）" : "就绪";
    let canMigrate = true;

    if (commonCols.length === 0) {
      status = "no_common_columns";
      statusText = "源表与目标表没有同名列";
      canMigrate = false;
    } else if (mode === "upsert" && pkCols.length === 0) {
      status = "no_pk_for_upsert";
      statusText = "无主键，安全合并不可用（请改用清空覆盖）";
      canMigrate = false;
    }

    if (sourceOnly.length > 0 && canMigrate) {
      warnings.push(`表 ${st.name}：目标库缺少列 ${sourceOnly.join(", ")}，迁移时将跳过这些列。`);
    }
    if (targetRows !== null && targetRows > sourceRows) {
      warnings.push(
        `表 ${st.name}：目标库当前行数 (${targetRows}) 大于源库 (${sourceRows})，${
          mode === "replace" ? "清空覆盖会减少目标库行数" : "安全合并会保留目标库多余记录"
        }。`
      );
    }

    plans.push({
      table: st.name,
      label: tableDocs[st.name]?.label || st.label || st.name,
      source_rows: sourceRows,
      target_rows: targetRows,
      delta,
      target_exists: true,
      common_columns: commonCols,
      source_only_columns: sourceOnly,
      target_only_columns: targetOnly,
      pk_columns: pkCols,
      status,
      status_text: statusText,
      can_migrate: canMigrate,
      default_selected: canMigrate && (targetRows === null || targetRows !== sourceRows || sourceRows > 0),
    });
  }

  return { tables: plans, warnings };
}

export async function planCrossDbMigration(
  project: ProjectProfile,
  opts: {
    source_id: string;
    target_id: string;
    mode?: MigrationMode;
    create_missing_tables?: boolean;
    tables?: string[];
  }
): Promise<MigrationPlanResponse> {
  const mode: MigrationMode = opts.mode === "replace" ? "replace" : "upsert";
  const createMissingTables = opts.create_missing_tables !== false;
  if (!opts.source_id || !opts.target_id) {
    throw new Error("请选择源数据库与目标数据库");
  }
  if (opts.source_id === opts.target_id) {
    throw new Error("源数据库与目标数据库不能相同");
  }

  const allSources = resolveProjectDataSources(project);
  const srcRaw = assertSqlSourceReady(
    allSources.find((s) => s.id === opts.source_id),
    "源"
  );
  const tgtRaw = assertSqlSourceReady(
    allSources.find((s) => s.id === opts.target_id),
    "目标"
  );

  // 目标若是未初始化的本地 SQLite 文件且允许建表，可放行自动建库
  const [srcInspected, tgtInspected] = await Promise.all([
    inspectDataSource(project, srcRaw, { forceRefresh: true }),
    inspectDataSource(project, tgtRaw, { forceRefresh: true }),
  ]);

  if (srcInspected.status !== "online") {
    throw new Error(`源数据库「${srcInspected.label}」不可用：${srcInspected.error || srcInspected.status_text}`);
  }
  const targetCanBootstrapSqlite =
    tgtInspected.kind === "sqlite" && tgtInspected.status === "uninitialized" && createMissingTables;
  if (tgtInspected.status !== "online" && !targetCanBootstrapSqlite) {
    throw new Error(`目标数据库「${tgtInspected.label}」不可用：${tgtInspected.error || tgtInspected.status_text}`);
  }

  const normalizedTgt: PublicStudioDataSource = targetCanBootstrapSqlite
    ? { ...tgtInspected, tables: [] }
    : tgtInspected;

  const { tables, warnings } = buildTablePlans(
    project,
    srcInspected,
    normalizedTgt,
    mode,
    createMissingTables,
    opts.tables
  );

  if (targetCanBootstrapSqlite) {
    warnings.unshift(`目标 SQLite 文件尚不存在，执行迁移时将自动创建该数据库文件并建表。`);
  }

  const totalSourceRows = tables.reduce((acc, t) => acc + t.source_rows, 0);
  const totalTargetRows = tables.reduce((acc, t) => acc + (t.target_rows ?? 0), 0);
  const migratable = tables.filter((t) => t.can_migrate);
  const estimatedRowsToCopy = migratable.reduce((acc, t) => acc + t.source_rows, 0);

  return {
    source: {
      id: srcInspected.id,
      label: srcInspected.label,
      kind: srcInspected.kind,
      engine_label: srcInspected.engine_label,
      status: srcInspected.status,
    },
    target: {
      id: tgtInspected.id,
      label: tgtInspected.label,
      kind: tgtInspected.kind,
      engine_label: tgtInspected.engine_label,
      status: tgtInspected.status,
    },
    mode,
    create_missing_tables: createMissingTables,
    tables,
    warnings,
    total_source_rows: totalSourceRows,
    total_target_rows: totalTargetRows,
    estimated_rows_to_copy: estimatedRowsToCopy,
    migratable_tables: migratable.length,
    can_execute: migratable.length > 0,
  };
}

export async function executeCrossDbMigration(
  project: ProjectProfile,
  opts: {
    source_id: string;
    target_id: string;
    tables: string[];
    mode?: MigrationMode;
    create_missing_tables?: boolean;
    confirm_replace?: boolean;
  }
): Promise<MigrationExecuteResponse> {
  const tStart = performance.now();
  const mode: MigrationMode = opts.mode === "replace" ? "replace" : "upsert";
  const createMissingTables = opts.create_missing_tables !== false;

  if (!Array.isArray(opts.tables) || opts.tables.length === 0) {
    throw new Error("请至少选择一张要迁移的数据表");
  }
  if (mode === "replace" && !opts.confirm_replace) {
    throw new Error("清空覆盖模式必须经过明确二次确认（confirm_replace: true）");
  }

  const allSources = resolveProjectDataSources(project);
  const srcRaw = assertSqlSourceReady(
    allSources.find((s) => s.id === opts.source_id),
    "源"
  );
  const tgtRaw = assertSqlSourceReady(
    allSources.find((s) => s.id === opts.target_id),
    "目标"
  );

  // 先执行一次严格预演校验，保证表和列元数据都是最新的
  const plan = await planCrossDbMigration(project, {
    source_id: opts.source_id,
    target_id: opts.target_id,
    mode,
    create_missing_tables: createMissingTables,
    tables: opts.tables,
  });

  const srcInspectedBefore = await inspectDataSource(project, srcRaw);
  const tgtInspectedBefore = await inspectDataSource(project, tgtRaw);
  const srcTableMetaMap = new Map(srcInspectedBefore.tables.map((t) => [t.name, t]));
  const tgtTableMetaMap = new Map(tgtInspectedBefore.tables.map((t) => [t.name, t]));

  const results: MigrationTableExecResult[] = [];
  let totalRowsWritten = 0;

  for (const tPlan of plan.tables) {
    const t0 = performance.now();
    if (!tPlan.can_migrate) {
      results.push({
        table: tPlan.table,
        label: tPlan.label,
        status: "skipped",
        created_table: false,
        source_before: tPlan.source_rows,
        target_before: tPlan.target_rows,
        rows_written: 0,
        source_after: tPlan.source_rows,
        target_after: tPlan.target_rows,
        parity_ok: false,
        duration_ms: Number((performance.now() - t0).toFixed(1)),
        error: tPlan.status_text,
      });
      continue;
    }

    try {
      const srcTbl = srcTableMetaMap.get(tPlan.table);
      const tgtTbl = tgtTableMetaMap.get(tPlan.table);
      const srcCols = srcTbl?.columns || [];
      const needCreate = !tPlan.target_exists && createMissingTables;
      const ddl =
        needCreate && srcCols.length > 0
          ? compileCreateTableDdl(tPlan.table, srcCols, tgtRaw.dialect === "postgres" ? "postgres" : "sqlite-family")
          : undefined;

      const targetColMetaMap = new Map<string, StudioColumnMeta>();
      for (const c of tgtTbl?.columns || srcCols) {
        targetColMetaMap.set(c.name, c);
      }

      const rawRows = await readAllRawRowsFromSource(srcRaw, tPlan.table, tPlan.pk_columns);
      const written = await writeRowsToTarget({
        target: tgtRaw,
        tableName: tPlan.table,
        columns: tPlan.common_columns,
        targetColumnMeta: targetColMetaMap,
        pkCols: tPlan.pk_columns,
        rows: rawRows,
        mode,
        createTableDdl: ddl,
      });
      totalRowsWritten += written;

      results.push({
        table: tPlan.table,
        label: tPlan.label,
        status: "ok",
        created_table: Boolean(ddl),
        source_before: tPlan.source_rows,
        target_before: tPlan.target_rows,
        rows_written: written,
        source_after: tPlan.source_rows,
        target_after: null, // 下面统一重探回填
        parity_ok: false,
        duration_ms: Number((performance.now() - t0).toFixed(1)),
      });
    } catch (err) {
      results.push({
        table: tPlan.table,
        label: tPlan.label,
        status: "error",
        created_table: false,
        source_before: tPlan.source_rows,
        target_before: tPlan.target_rows,
        rows_written: 0,
        source_after: tPlan.source_rows,
        target_after: tPlan.target_rows,
        parity_ok: false,
        duration_ms: Number((performance.now() - t0).toFixed(1)),
        error: redactString(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  // 清理缓存并强制重探源/目标库，产出迁移后实时一致性核验结果
  invalidateStudioCaches(project.id);
  const freshSources = resolveProjectDataSources(project);
  const freshSrc = freshSources.find((s) => s.id === opts.source_id) || srcRaw;
  const freshTgt = freshSources.find((s) => s.id === opts.target_id) || tgtRaw;

  const [srcAfter, tgtAfter] = await Promise.all([
    inspectDataSource(project, freshSrc, { forceRefresh: true }),
    inspectDataSource(project, freshTgt, { forceRefresh: true }),
  ]);
  const srcAfterMap = new Map(srcAfter.tables.map((t) => [t.name, t.row_count]));
  const tgtAfterMap = new Map(tgtAfter.tables.map((t) => [t.name, t.row_count]));

  for (const r of results) {
    const sa = srcAfterMap.get(r.table);
    const ta = tgtAfterMap.get(r.table);
    if (typeof sa === "number" && sa >= 0) r.source_after = sa;
    r.target_after = typeof ta === "number" && ta >= 0 ? ta : r.target_after;
    if (r.status === "ok" && r.target_after !== null) {
      r.parity_ok = mode === "replace" ? r.target_after === r.source_after : r.target_after >= r.source_after;
    }
  }

  const migratedCount = results.filter((r) => r.status === "ok").length;
  const hasErr = results.some((r) => r.status === "error");
  const overallParity = !hasErr && results.filter((r) => r.status === "ok").every((r) => r.parity_ok);
  const totalDuration = Number((performance.now() - tStart).toFixed(1));

  // 记录审计历史（严禁写入任何敏感数据或连接串）
  try {
    appendSyncHistory({
      kind: "cross_db_migrate",
      target: `${srcRaw.label} → ${tgtRaw.label}`,
      status: hasErr ? "error" : "ok",
      summary: `${mode === "replace" ? "清空覆盖" : "安全合并"} · ${migratedCount} 张表 · ${totalRowsWritten} 行`,
      detail: {
        project_id: project.id,
        source_id: srcRaw.id,
        target_id: tgtRaw.id,
        mode,
        overall_parity_ok: overallParity,
      },
      duration_ms: Math.round(totalDuration),
    });
  } catch {
    // 审计写盘失败不影响迁移结果返回
  }

  return {
    ok: !hasErr,
    source_id: srcRaw.id,
    target_id: tgtRaw.id,
    source_label: srcRaw.label,
    target_label: tgtRaw.label,
    mode,
    total_tables_migrated: migratedCount,
    total_rows_written: totalRowsWritten,
    overall_parity_ok: overallParity,
    duration_ms: totalDuration,
    tables: results,
  };
}
