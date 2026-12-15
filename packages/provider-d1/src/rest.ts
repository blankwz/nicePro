import {
  NiceProError,
  createDefaultCapabilityMatrix,
  redactString,
  type BoundStatement,
  type ExecutionContext,
  type ProviderDescription,
  type QueryResult,
  type SqlProvider,
} from "@nicepro/core";
import { encodeD1Param, mapD1Error } from "./binding.js";

export interface D1RestProviderOptions {
  readonly accountId: string;
  readonly databaseId: string;
  readonly apiToken: string;
  readonly backendId?: string;
  readonly datasetId?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}

interface D1RestResponse<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: Array<{
    results?: T[];
    success?: boolean;
    meta?: { changes?: number; last_row_id?: number };
  }>;
}

/**
 * Cloudflare D1 REST Provider (Node transport).
 * Strictly separates capabilities from D1 Binding:
 * - interactiveTransactions: unsupported
 * - atomicBatch: unverified (explicitly refused unless verified by real failure-injection)
 * - Never auto-retries write timeouts (returns COMMIT_UNKNOWN with retryable=false).
 */
export class D1RestProvider implements SqlProvider {
  private readonly endpoint: string;
  private readonly apiToken: string;
  private readonly backendId: string;
  private readonly datasetId: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: D1RestProviderOptions) {
    const base = (options.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/+$/, "");
    this.endpoint = `${base}/accounts/${encodeURIComponent(options.accountId)}/d1/database/${encodeURIComponent(options.databaseId)}/query`;
    this.apiToken = options.apiToken;
    this.backendId = options.backendId ?? `d1-rest:${options.databaseId}`;
    this.datasetId = options.datasetId ?? "default";
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async describe(): Promise<ProviderDescription> {
    return {
      kind: "sql",
      provider: "d1",
      transport: "d1-rest",
      runtime: "node",
      version: "rest-v4",
      schemaVersion: null,
      backendId: this.backendId,
      datasetId: this.datasetId,
      capabilities: createDefaultCapabilityMatrix({
        atomicBatch: "unverified",
        interactiveTransactions: "unsupported",
        compareAndSwap: "supported",
        jsonRead: "supported",
        streamingRows: "unsupported",
        blobValues: "unverified",
        fullTextSearch: "supported",
        snapshotExport: "unverified",
      }),
    };
  }

  public async execute<T = Record<string, unknown>>(
    statement: BoundStatement,
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onOuterAbort = () => controller.abort();
    ctx.signal.addEventListener("abort", onOuterAbort, { once: true });

    try {
      const response = await this.fetchFn(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sql: statement.sql,
          params: statement.params.map(encodeD1Param),
        }),
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new NiceProError({
          code: "UNAUTHORIZED",
          message: `D1 REST authentication/authorization failed (${response.status})`,
        });
      }
      if (response.status === 429) {
        throw new NiceProError({
          code: "RATE_LIMITED",
          message: "D1 REST rate limited (429)",
          retryable: statement.readOnly,
        });
      }

      const payload = (await response.json()) as D1RestResponse<T>;
      if (!response.ok || !payload.success) {
        const msg = payload.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
        throw mapD1Error(new Error(redactString(msg)), !statement.readOnly);
      }

      const first = payload.result?.[0];
      const rows = (first?.results ?? []) as T[];
      const changes = first?.meta?.changes;
      return {
        rows,
        affectedRows: typeof changes === "number" && rows.length === 0 ? changes : rows.length,
        ...(first?.meta?.last_row_id !== undefined
          ? { lastInsertId: String(first.meta.last_row_id) }
          : {}),
      };
    } catch (err) {
      if (err instanceof NiceProError) throw err;
      const isAbort = err instanceof Error && err.name === "AbortError";
      if (isAbort || controller.signal.aborted) {
        throw new NiceProError({
          code: statement.readOnly ? "TIMEOUT" : "COMMIT_UNKNOWN",
          message: statement.readOnly
            ? "D1 REST read request timed out"
            : "D1 REST write timed out; commit status is unknown (do not blindly retry)",
          retryable: false,
          cause: err,
        });
      }
      throw mapD1Error(err, !statement.readOnly);
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onOuterAbort);
    }
  }

  public async atomicBatch<T = Record<string, unknown>>(
    _statements: readonly BoundStatement[],
    _ctx: ExecutionContext,
  ): Promise<QueryResult<T>[]> {
    throw new NiceProError({
      code: "UNSUPPORTED_CAPABILITY",
      message:
        "D1 REST transport does not claim verified atomicBatch semantics; use D1 Binding on Workers for atomicBatch",
      details: { transport: "d1-rest", capability: "atomicBatch", state: "unverified" },
    });
  }

  public async close(): Promise<void> {
    // Stateless HTTP transport
  }
}
