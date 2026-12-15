import pg, { type Pool, type PoolClient, type QueryResult as PgQueryResult } from "pg";
import {
  NiceProError,
  createDefaultCapabilityMatrix,
  redactString,
  type BoundStatement,
  type ExecutionContext,
  type ProviderDescription,
  type QueryResult,
  type SqlProvider,
  type TypedParameter,
} from "@nicepro/core";

export interface PostgresProviderOptions {
  readonly connectionString: string;
  readonly backendId?: string;
  readonly datasetId?: string;
  readonly poolMax?: number;
  readonly connectionTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  readonly sslMode?: "disable" | "require" | "verify-full";
  /** Optional injected pool for unit testing transaction/client affinity. */
  readonly pool?: Pool;
}

export function encodePostgresParam(param: TypedParameter): unknown {
  if (param.value === null || param.value === undefined) return null;
  switch (param.type) {
    case "boolean":
      return Boolean(param.value);
    case "json":
      return typeof param.value === "string" ? param.value : JSON.stringify(param.value);
    case "int64":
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

export function mapPostgresError(err: unknown): NiceProError {
  if (err instanceof NiceProError) return err;
  const pgErr = err as { code?: string; message?: string };
  const sqlState = pgErr?.code ?? "";
  const safeMsg = redactString(pgErr?.message ?? String(err));

  if (
    sqlState === "23505" ||
    sqlState === "23503" ||
    sqlState === "23514" ||
    sqlState === "23502"
  ) {
    return new NiceProError({
      code: "CONSTRAINT",
      message: `PostgreSQL constraint violation (${sqlState})`,
      details: { sqlState },
      cause: err,
    });
  }
  if (sqlState === "40001" || sqlState === "40P01") {
    return new NiceProError({
      code: "CONFLICT",
      message: `PostgreSQL concurrency conflict (${sqlState})`,
      details: { sqlState },
      cause: err,
    });
  }
  if (sqlState === "57014" || safeMsg.toLowerCase().includes("timeout")) {
    return new NiceProError({
      code: "TIMEOUT",
      message: `PostgreSQL timeout: ${safeMsg}`,
      retryable: false,
      details: { sqlState: sqlState || "TIMEOUT" },
      cause: err,
    });
  }
  if (sqlState.startsWith("08") || safeMsg.includes("ECONNREFUSED") || safeMsg.includes("ETIMEDOUT")) {
    return new NiceProError({
      code: "UNAVAILABLE",
      message: `PostgreSQL unavailable: ${safeMsg}`,
      details: { sqlState: sqlState || "CONNECTION_ERROR" },
      cause: err,
    });
  }
  return new NiceProError({
    code: "INTERNAL_ERROR",
    message: `PostgreSQL error: ${safeMsg}`,
    details: { sqlState: sqlState || "UNKNOWN" },
    cause: err,
  });
}

function toQueryResult<T>(res: PgQueryResult): QueryResult<T> {
  return {
    rows: (res.rows ?? []) as T[],
    affectedRows: res.rowCount ?? res.rows?.length ?? 0,
  };
}

export class PostgresProvider implements SqlProvider {
  private readonly pool: Pool;
  private readonly backendId: string;
  private readonly datasetId: string;
  private closed = false;

  constructor(options: PostgresProviderOptions) {
    if (options.pool) {
      this.pool = options.pool;
    } else {
      const ssl =
        options.sslMode === "require"
          ? { rejectUnauthorized: false }
          : options.sslMode === "verify-full"
            ? { rejectUnauthorized: true }
            : false;
      this.pool = new pg.Pool({
        connectionString: options.connectionString,
        max: options.poolMax ?? 5,
        connectionTimeoutMillis: options.connectionTimeoutMs ?? 5000,
        statement_timeout: options.statementTimeoutMs ?? 15000,
        ssl,
      });
    }
    this.backendId = options.backendId ?? "postgres:isolated";
    this.datasetId = options.datasetId ?? "default";
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new NiceProError({ code: "UNAVAILABLE", message: "PostgreSQL provider is closed" });
    }
  }

  public async describe(): Promise<ProviderDescription> {
    this.assertOpen();
    try {
      const res = await this.pool.query<{ version: string }>("SHOW server_version");
      const version = res.rows[0]?.version ?? "unknown";
      return {
        kind: "sql",
        provider: "postgres",
        transport: "tcp",
        runtime: "node",
        version,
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
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  public async execute<T = Record<string, unknown>>(
    statement: BoundStatement,
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before PostgreSQL query" });
    }
    try {
      const values = statement.params.map(encodePostgresParam);
      const res = await this.pool.query(statement.sql, values);
      return toQueryResult<T>(res);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }

  /**
   * Executes all statements sequentially on ONE pinned PoolClient inside BEGIN..COMMIT.
   * Any error triggers ROLLBACK on that exact same client before releasing it.
   */
  public async atomicBatch<T = Record<string, unknown>>(
    statements: readonly BoundStatement[],
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>[]> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before PostgreSQL batch" });
    }
    let client: PoolClient | null = null;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      const results: QueryResult<T>[] = [];
      for (const stmt of statements) {
        const values = stmt.params.map(encodePostgresParam);
        const res = await client.query(stmt.sql, values);
        results.push(toQueryResult<T>(res));
      }
      await client.query("COMMIT");
      return results;
    } catch (err) {
      if (client) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error
        }
      }
      throw mapPostgresError(err);
    } finally {
      if (client) {
        client.release();
      }
    }
  }

  public async interactiveTransaction<R>(
    fn: (txExec: <T = Record<string, unknown>>(stmt: BoundStatement) => Promise<QueryResult<T>>) => Promise<R>,
    ctx: ExecutionContext,
  ): Promise<R> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before PostgreSQL transaction" });
    }
    let client: PoolClient | null = null;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      const pinned = client;
      const result = await fn(async <T = Record<string, unknown>>(stmt: BoundStatement) => {
        const res = await pinned.query(stmt.sql, stmt.params.map(encodePostgresParam));
        return toQueryResult<T>(res);
      });
      await client.query("COMMIT");
      return result;
    } catch (err) {
      if (client) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error
        }
      }
      throw mapPostgresError(err);
    } finally {
      if (client) {
        client.release();
      }
    }
  }

  public async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.pool.end();
    }
  }
}
