import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  NiceProError,
  createDefaultCapabilityMatrix,
  type BoundStatement,
  type ExecutionContext,
  type ProviderDescription,
  type QueryResult,
  type SqlProvider,
  type TypedParameter,
} from "@nicepro/core";

export interface SqliteProviderOptions {
  readonly filePath: string;
  readonly backendId?: string;
  readonly datasetId?: string;
  readonly journalMode?: "WAL" | "DELETE" | "TRUNCATE";
  readonly foreignKeys?: boolean;
  readonly busyTimeoutMs?: number;
}

function encodeSqliteParam(param: TypedParameter): unknown {
  if (param.value === null || param.value === undefined) return null;
  switch (param.type) {
    case "boolean":
      return param.value ? 1 : 0;
    case "json":
      return typeof param.value === "string" ? param.value : JSON.stringify(param.value);
    case "int64":
      return String(param.value);
    case "decimal":
      return String(param.value);
    case "bytes":
      if (param.value instanceof Uint8Array) return Buffer.from(param.value);
      if (typeof param.value === "string") return Buffer.from(param.value, "base64");
      return param.value;
    default:
      return param.value;
  }
}

function mapSqliteError(err: unknown): NiceProError {
  if (err instanceof NiceProError) return err;
  const code = (err as { code?: string })?.code ?? "";
  const message = err instanceof Error ? err.message : String(err);

  if (code.startsWith("SQLITE_CONSTRAINT")) {
    return new NiceProError({
      code: "CONSTRAINT",
      message: `SQLite constraint violation: ${code}`,
      details: { sqliteCode: code },
      cause: err,
    });
  }
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
    return new NiceProError({
      code: "TIMEOUT",
      message: `SQLite database busy/locked: ${code}`,
      retryable: false,
      details: { sqliteCode: code },
      cause: err,
    });
  }
  return new NiceProError({
    code: "INTERNAL_ERROR",
    message: `SQLite execution error: ${message}`,
    details: { sqliteCode: code || "UNKNOWN" },
    cause: err,
  });
}

export class SqliteProvider implements SqlProvider {
  private readonly db: Database.Database;
  private readonly backendId: string;
  private readonly datasetId: string;
  private closed = false;

  constructor(options: SqliteProviderOptions) {
    if (!options.filePath || options.filePath === ":memory:") {
      // Allow :memory: only if caller explicitly passed it for unit tests; normal paths create parent dir
    } else {
      fs.mkdirSync(path.dirname(options.filePath), { recursive: true });
    }

    this.db = new Database(options.filePath);
    this.backendId = options.backendId ?? `sqlite:${path.basename(options.filePath)}`;
    this.datasetId = options.datasetId ?? "default";

    const journalMode = options.journalMode ?? "WAL";
    const foreignKeys = options.foreignKeys ?? true;
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;

    if (options.filePath !== ":memory:") {
      this.db.pragma(`journal_mode = ${journalMode}`);
    }
    this.db.pragma(`foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
    this.db.pragma(`busy_timeout = ${busyTimeoutMs}`);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new NiceProError({
        code: "UNAVAILABLE",
        message: "SQLite provider has been closed",
      });
    }
  }

  private runStatement<T>(statement: BoundStatement): QueryResult<T> {
    const stmt = this.db.prepare(statement.sql);
    const bound = statement.params.map(encodeSqliteParam);
    if (stmt.reader) {
      const rows = stmt.all(...bound) as T[];
      return {
        rows,
        affectedRows: rows.length,
      };
    }
    const info = stmt.run(...bound);
    return {
      rows: [],
      affectedRows: info.changes,
      ...(info.lastInsertRowid !== undefined ? { lastInsertId: String(info.lastInsertRowid) } : {}),
    };
  }

  public async describe(): Promise<ProviderDescription> {
    this.assertOpen();
    const row = this.db.prepare("SELECT sqlite_version() AS version").get() as { version: string };
    return {
      kind: "sql",
      provider: "sqlite",
      transport: "native-file",
      runtime: "node",
      version: row.version,
      schemaVersion: null,
      backendId: this.backendId,
      datasetId: this.datasetId,
      capabilities: createDefaultCapabilityMatrix({
        atomicBatch: "supported",
        interactiveTransactions: "supported",
        compareAndSwap: "supported",
        jsonRead: "supported",
        streamingRows: "supported",
        blobValues: "supported",
        fullTextSearch: "supported",
        snapshotExport: "supported",
      }),
    };
  }

  public async execute<T = Record<string, unknown>>(
    statement: BoundStatement,
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before SQLite run" });
    }
    try {
      return this.runStatement<T>(statement);
    } catch (err) {
      throw mapSqliteError(err);
    }
  }

  public async atomicBatch<T = Record<string, unknown>>(
    statements: readonly BoundStatement[],
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>[]> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before SQLite batch" });
    }
    try {
      const tx = this.db.transaction((stmts: readonly BoundStatement[]) => {
        const results: QueryResult<T>[] = [];
        for (const s of stmts) {
          results.push(this.runStatement<T>(s));
        }
        return results;
      });
      return tx(statements);
    } catch (err) {
      throw mapSqliteError(err);
    }
  }

  public execRawDdl(ddl: string): void {
    this.assertOpen();
    try {
      this.db.exec(ddl);
    } catch (err) {
      throw mapSqliteError(err);
    }
  }

  public async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
