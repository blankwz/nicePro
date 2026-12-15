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

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
}

export interface D1ResultLike<T = Record<string, unknown>> {
  results?: T[];
  success: boolean;
  error?: string;
  meta?: {
    changes?: number;
    last_row_id?: number;
    rows_read?: number;
    rows_written?: number;
  };
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>;
}

export function encodeD1Param(param: TypedParameter): unknown {
  if (param.value === null || param.value === undefined) return null;
  switch (param.type) {
    case "boolean":
      return param.value ? 1 : 0;
    case "json":
      return typeof param.value === "string" ? param.value : JSON.stringify(param.value);
    case "int64":
    case "decimal":
      return String(param.value);
    default:
      return param.value;
  }
}

export function mapD1Error(err: unknown, isWrite: boolean): NiceProError {
  if (err instanceof NiceProError) return err;
  const msg = redactString(err instanceof Error ? err.message : String(err));
  const lower = msg.toLowerCase();

  if (
    lower.includes("constraint") ||
    lower.includes("unique") ||
    lower.includes("foreign key") ||
    lower.includes("check failed")
  ) {
    return new NiceProError({
      code: "CONSTRAINT",
      message: `D1 constraint violation: ${msg}`,
      cause: err,
    });
  }
  if (lower.includes("timeout") || lower.includes("aborted")) {
    return new NiceProError({
      code: isWrite ? "COMMIT_UNKNOWN" : "TIMEOUT",
      message: isWrite
        ? `D1 write outcome unknown after timeout/abort: ${msg}`
        : `D1 read timeout: ${msg}`,
      retryable: false,
      cause: err,
    });
  }
  return new NiceProError({
    code: "INTERNAL_ERROR",
    message: `D1 execution error: ${msg}`,
    cause: err,
  });
}

function normalizeD1Result<T>(res: D1ResultLike<T>): QueryResult<T> {
  if (!res.success) {
    throw mapD1Error(new Error(res.error ?? "D1 statement failed"), true);
  }
  const rows = (res.results ?? []) as T[];
  const changes = res.meta?.changes;
  return {
    rows,
    affectedRows: typeof changes === "number" && rows.length === 0 ? changes : rows.length,
    ...(res.meta?.last_row_id !== undefined ? { lastInsertId: String(res.meta.last_row_id) } : {}),
  };
}

export interface D1BindingProviderOptions {
  readonly db: D1DatabaseLike;
  readonly backendId?: string;
  readonly datasetId?: string;
}

/**
 * Cloudflare D1 Binding Provider (Workers runtime).
 * Uses native D1Database.batch() for atomicBatch; explicitly marks interactiveTransactions=unsupported.
 */
export class D1BindingProvider implements SqlProvider {
  private readonly db: D1DatabaseLike;
  private readonly backendId: string;
  private readonly datasetId: string;

  constructor(options: D1BindingProviderOptions) {
    this.db = options.db;
    this.backendId = options.backendId ?? "d1:binding";
    this.datasetId = options.datasetId ?? "default";
  }

  public async describe(): Promise<ProviderDescription> {
    // Cloudflare D1's SQLite authorizer blocks sqlite_version(); use a safe health query.
    await this.db.prepare("SELECT 1 AS ok").all<{ ok: number }>();
    return {
      kind: "sql",
      provider: "d1",
      transport: "d1-binding",
      runtime: "workers",
      version: "d1-binding",
      schemaVersion: null,
      backendId: this.backendId,
      datasetId: this.datasetId,
      capabilities: createDefaultCapabilityMatrix({
        atomicBatch: "supported",
        interactiveTransactions: "unsupported",
        compareAndSwap: "supported",
        jsonRead: "supported",
        streamingRows: "unsupported",
        blobValues: "supported",
        fullTextSearch: "supported",
        snapshotExport: "unverified",
      }),
    };
  }

  public async execute<T = Record<string, unknown>>(
    statement: BoundStatement,
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>> {
    if (ctx.signal.aborted) {
      throw new NiceProError({
        code: statement.readOnly ? "TIMEOUT" : "COMMIT_UNKNOWN",
        message: "Execution aborted before D1 query",
        retryable: false,
      });
    }
    try {
      const bound = statement.params.map(encodeD1Param);
      const prepared = this.db.prepare(statement.sql).bind(...bound);
      const res = await prepared.all<T>();
      return normalizeD1Result(res);
    } catch (err) {
      throw mapD1Error(err, !statement.readOnly);
    }
  }

  public async atomicBatch<T = Record<string, unknown>>(
    statements: readonly BoundStatement[],
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>[]> {
    if (ctx.signal.aborted) {
      throw new NiceProError({
        code: "COMMIT_UNKNOWN",
        message: "Execution aborted before D1 batch",
        retryable: false,
      });
    }
    try {
      const prepared = statements.map((s) =>
        this.db.prepare(s.sql).bind(...s.params.map(encodeD1Param)),
      );
      const results = await this.db.batch<T>(prepared);
      return results.map((r) => normalizeD1Result(r));
    } catch (err) {
      throw mapD1Error(err, true);
    }
  }

  public async close(): Promise<void> {
    // D1 binding lifecycle is managed by Workers runtime
  }
}
