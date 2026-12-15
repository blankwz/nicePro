import {
  createClient,
  type Client,
  type InArgs,
  type InValue,
  type ResultSet,
  type TransactionMode,
} from "@libsql/client";
import { assertRemoteLibSqlUrl } from "@nicepro/config";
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

export interface LibSqlProviderOptions {
  readonly url: string;
  readonly authToken?: string;
  readonly backendId?: string;
  readonly datasetId?: string;
  readonly batchMode?: TransactionMode;
  /** Optional injected client for unit tests. */
  readonly client?: Client;
}

export function encodeLibSqlParam(param: TypedParameter): InValue {
  if (param.value === null || param.value === undefined) return null;
  switch (param.type) {
    case "boolean":
      return param.value ? 1 : 0;
    case "json":
      return typeof param.value === "string" ? param.value : JSON.stringify(param.value);
    case "int64":
    case "decimal":
      return String(param.value);
    case "bytes":
      if (param.value instanceof Uint8Array) return param.value;
      if (typeof param.value === "string") return Buffer.from(param.value, "base64");
      return null;
    case "int32":
      return Number(param.value);
    default:
      return String(param.value);
  }
}

export function mapLibSqlError(err: unknown): NiceProError {
  if (err instanceof NiceProError) return err;
  const code = String((err as { code?: string })?.code ?? "");
  const safeMsg = redactString(err instanceof Error ? err.message : String(err));

  if (code.includes("CONSTRAINT") || safeMsg.includes("UNIQUE constraint") || safeMsg.includes("CHECK constraint") || safeMsg.includes("FOREIGN KEY constraint")) {
    return new NiceProError({
      code: "CONSTRAINT",
      message: `libSQL constraint violation: ${code || "CONSTRAINT"}`,
      details: { libsqlCode: code || "CONSTRAINT" },
      cause: err,
    });
  }
  if (safeMsg.toLowerCase().includes("timeout") || code === "ETIMEDOUT") {
    return new NiceProError({
      code: "TIMEOUT",
      message: `libSQL timeout: ${safeMsg}`,
      retryable: false,
      details: { libsqlCode: code || "TIMEOUT" },
      cause: err,
    });
  }
  if (
    safeMsg.includes("ECONNREFUSED") ||
    safeMsg.includes("fetch failed") ||
    code === "SERVER_ERROR"
  ) {
    return new NiceProError({
      code: "UNAVAILABLE",
      message: `libSQL remote server unavailable: ${safeMsg}`,
      details: { libsqlCode: code || "UNAVAILABLE" },
      cause: err,
    });
  }
  return new NiceProError({
    code: "INTERNAL_ERROR",
    message: `libSQL error: ${safeMsg}`,
    details: { libsqlCode: code || "UNKNOWN" },
    cause: err,
  });
}

function normalizeResultSet<T>(rs: ResultSet): QueryResult<T> {
  const rows: T[] = rs.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < rs.columns.length; i++) {
      const col = rs.columns[i]!;
      obj[col] = row[i];
    }
    return obj as T;
  });
  return {
    rows,
    affectedRows: rs.rowsAffected ?? rows.length,
    ...(rs.lastInsertRowid !== undefined ? { lastInsertId: rs.lastInsertRowid.toString() } : {}),
  };
}

export class LibSqlProvider implements SqlProvider {
  private readonly client: Client;
  private readonly backendId: string;
  private readonly datasetId: string;
  private readonly batchMode: TransactionMode;
  private closed = false;

  constructor(options: LibSqlProviderOptions) {
    // Hard architectural constraint: never allow local file: or :memory: for remote libSQL
    assertRemoteLibSqlUrl(options.url);

    this.client =
      options.client ??
      createClient({
        url: options.url,
        ...(options.authToken !== undefined ? { authToken: options.authToken } : {}),
      });
    this.backendId = options.backendId ?? "libsql:remote";
    this.datasetId = options.datasetId ?? "default";
    this.batchMode = options.batchMode ?? "write";
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new NiceProError({ code: "UNAVAILABLE", message: "libSQL provider is closed" });
    }
  }

  public async describe(): Promise<ProviderDescription> {
    this.assertOpen();
    try {
      const rs = await this.client.execute("SELECT sqlite_version() AS version");
      const version = String(rs.rows[0]?.[0] ?? "unknown");
      return {
        kind: "sql",
        provider: "libsql",
        transport: "http-remote",
        runtime: "node",
        version,
        schemaVersion: null,
        backendId: this.backendId,
        datasetId: this.datasetId,
        capabilities: createDefaultCapabilityMatrix({
          atomicBatch: "supported",
          interactiveTransactions: "unverified",
          compareAndSwap: "supported",
          jsonRead: "supported",
          streamingRows: "unsupported",
          blobValues: "supported",
          fullTextSearch: "supported",
          snapshotExport: "unverified",
        }),
      };
    } catch (err) {
      throw mapLibSqlError(err);
    }
  }

  public async execute<T = Record<string, unknown>>(
    statement: BoundStatement,
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before libSQL query" });
    }
    try {
      const args: InArgs = statement.params.map(encodeLibSqlParam);
      const rs = await this.client.execute({ sql: statement.sql, args });
      return normalizeResultSet<T>(rs);
    } catch (err) {
      throw mapLibSqlError(err);
    }
  }

  public async atomicBatch<T = Record<string, unknown>>(
    statements: readonly BoundStatement[],
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>[]> {
    this.assertOpen();
    if (ctx.signal.aborted) {
      throw new NiceProError({ code: "TIMEOUT", message: "Execution aborted before libSQL batch" });
    }
    try {
      const batchInputs = statements.map((s) => ({
        sql: s.sql,
        args: s.params.map(encodeLibSqlParam) as InArgs,
      }));
      const results = await this.client.batch(batchInputs, this.batchMode);
      return results.map((rs) => normalizeResultSet<T>(rs));
    } catch (err) {
      throw mapLibSqlError(err);
    }
  }

  public async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.client.close();
    }
  }
}
