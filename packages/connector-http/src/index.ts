import {
  NiceProError,
  createDefaultCapabilityMatrix,
  redactString,
  type CanonicalErrorCode,
  type CapabilityMatrix,
  type ConnectorDescription,
  type ConnectorInvocation,
  type ConnectorResponse,
  type ExecutionContext,
  type HttpConnector,
  type RuntimeKind,
} from "@nicepro/core";

export interface HttpOperationErrorRule {
  readonly category: CanonicalErrorCode;
  readonly reason?: string;
  readonly keepFields?: readonly string[];
}

export interface HttpConnectorOperationSpec {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  readonly path: string;
  readonly readOnly?: boolean;
  readonly pathParams?: Readonly<Record<string, string>>;
  readonly queryParams?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyFields?: readonly string[];
  readonly bodyPointer?: string;
  readonly responsePointer?: string;
  readonly errors?: Readonly<Record<string, HttpOperationErrorRule>>;
}

export interface HttpConnectorOptions {
  readonly connectorId: string;
  readonly baseUrl: string;
  readonly allowedHosts?: readonly string[];
  readonly runtime?: RuntimeKind;
  readonly timeoutMs?: number;
  readonly auth?:
    | { readonly type: "none" }
    | { readonly type: "bearer"; readonly token: string }
    | { readonly type: "header"; readonly headerName: string; readonly token: string };
  readonly readRetryMaxAttempts?: number;
  readonly capabilities?: Partial<CapabilityMatrix>;
  readonly operations: Readonly<Record<string, HttpConnectorOperationSpec>>;
  readonly fetchFn?: typeof fetch;
}

export function resolveJsonPointer(obj: unknown, pointer: string): unknown {
  if (!pointer || pointer === "/") return obj;
  const parts = pointer
    .replace(/^\//, "")
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = obj;
  for (const seg of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function getInputValue(input: Readonly<Record<string, unknown>>, expr: string): unknown {
  if (expr.startsWith("/input/")) {
    return resolveJsonPointer(input, expr.slice("/input".length));
  }
  if (expr.startsWith("/")) {
    return resolveJsonPointer(input, expr);
  }
  return input[expr];
}

export class StandardHttpConnector implements HttpConnector {
  private readonly connectorId: string;
  private readonly baseUrl: URL;
  private readonly runtime: RuntimeKind;
  private readonly timeoutMs: number;
  private readonly auth: HttpConnectorOptions["auth"];
  private readonly readRetryMaxAttempts: number;
  private readonly capabilities: CapabilityMatrix;
  private readonly operations: Readonly<Record<string, HttpConnectorOperationSpec>>;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpConnectorOptions) {
    this.connectorId = options.connectorId;
    this.baseUrl = new URL(options.baseUrl);
    if (options.allowedHosts && options.allowedHosts.length > 0) {
      const allowed = new Set(options.allowedHosts.map((h) => h.toLowerCase()));
      if (!allowed.has(this.baseUrl.hostname.toLowerCase()) && !allowed.has(this.baseUrl.host.toLowerCase())) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Connector "${options.connectorId}" host "${this.baseUrl.host}" is not in allowedHosts`,
        });
      }
    }
    this.runtime = options.runtime ?? "node";
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.auth = options.auth ?? { type: "none" };
    this.readRetryMaxAttempts = Math.max(1, Math.min(options.readRetryMaxAttempts ?? 1, 5));
    this.capabilities = createDefaultCapabilityMatrix({
      atomicBatch: options.capabilities?.atomicBatch ?? "unsupported",
      interactiveTransactions: "unsupported",
      compareAndSwap: options.capabilities?.compareAndSwap ?? "unverified",
      jsonRead: options.capabilities?.jsonRead ?? "supported",
      streamingRows: "unsupported",
      blobValues: options.capabilities?.blobValues ?? "unverified",
      fullTextSearch: options.capabilities?.fullTextSearch ?? "unverified",
      snapshotExport: options.capabilities?.snapshotExport ?? "unsupported",
    });
    this.operations = options.operations;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async describe(): Promise<ConnectorDescription> {
    return {
      kind: "http",
      connectorId: this.connectorId,
      runtime: this.runtime,
      version: "1.0.0",
      capabilities: this.capabilities,
    };
  }

  private buildUrl(op: HttpConnectorOperationSpec, input: Readonly<Record<string, unknown>>): string {
    let resolvedPath = op.path;
    if (op.pathParams) {
      for (const [paramName, expr] of Object.entries(op.pathParams)) {
        const val = getInputValue(input, expr);
        if (val === undefined || val === null || val === "") {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `Missing required path parameter "${paramName}"`,
          });
        }
        resolvedPath = resolvedPath.replace(
          `{${paramName}}`,
          encodeURIComponent(String(val)),
        );
      }
    }

    // Never allow client input to override baseUrl origin
    const url = new URL(resolvedPath, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: "Resolved connector URL escaped configured baseUrl origin",
      });
    }

    if (op.queryParams) {
      const sp = new URLSearchParams();
      for (const [qName, expr] of Object.entries(op.queryParams)) {
        const val = getInputValue(input, expr);
        if (val !== undefined && val !== null) {
          sp.set(qName, String(val));
        }
      }
      const qs = sp.toString();
      if (qs) url.search = qs;
    }
    return url.toString();
  }

  private buildHeaders(
    op: HttpConnectorOperationSpec,
    input: Readonly<Record<string, unknown>>,
    idempotencyKey?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    // Only configured auth and explicitly mapped headers are sent (never cookies or unmapped headers)
    if (this.auth?.type === "bearer") {
      headers["Authorization"] = `Bearer ${this.auth.token}`;
    } else if (this.auth?.type === "header") {
      headers[this.auth.headerName] = this.auth.token;
    }

    if (op.headers) {
      for (const [hName, expr] of Object.entries(op.headers)) {
        if (hName.toLowerCase() === "authorization" || hName.toLowerCase() === "cookie") {
          continue;
        }
        const val = getInputValue(input, expr);
        if (val !== undefined && val !== null && val !== "") {
          headers[hName] = String(val);
        }
      }
    }

    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }
    return headers;
  }

  private buildBody(op: HttpConnectorOperationSpec, input: Readonly<Record<string, unknown>>): unknown {
    if (op.method === "GET" || op.method === "HEAD") return undefined;
    if (op.bodyPointer) {
      return getInputValue(input, op.bodyPointer);
    }
    if (op.bodyFields) {
      const out: Record<string, unknown> = {};
      for (const field of op.bodyFields) {
        if (field in input) {
          out[field] = input[field];
        }
      }
      return out;
    }
    return undefined;
  }

  public async invoke<T = unknown>(
    invocation: ConnectorInvocation,
    ctx: ExecutionContext,
  ): Promise<ConnectorResponse<T>> {
    const op = this.operations[invocation.operationId];
    if (!op) {
      throw new NiceProError({
        code: "NOT_FOUND",
        message: `Connector operation "${invocation.operationId}" is not defined`,
      });
    }

    const url = this.buildUrl(op, invocation.input);
    const headers = this.buildHeaders(op, invocation.input, invocation.idempotencyKey);
    const bodyObj = this.buildBody(op, invocation.input);
    const isReadOnly = op.readOnly === true && (op.method === "GET" || op.method === "HEAD");
    const maxAttempts = isReadOnly ? this.readRetryMaxAttempts : 1;

    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const onOuterAbort = () => controller.abort();
      ctx.signal.addEventListener("abort", onOuterAbort, { once: true });

      try {
        const init: RequestInit = {
          method: op.method,
          headers: {
            ...headers,
            ...(bodyObj !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(bodyObj !== undefined ? { body: JSON.stringify(bodyObj) } : {}),
          signal: controller.signal,
        };

        const response = await this.fetchFn(url, init);
        const ct = response.headers.get("content-type") ?? "";
        const rawData = ct.includes("application/json")
          ? await response.json()
          : await response.text();

        if (!response.ok) {
          const statusKey = String(response.status);
          const rule = op.errors?.[statusKey];
          const kept: Record<string, unknown> = {};
          if (rule?.keepFields && rawData && typeof rawData === "object") {
            for (const f of rule.keepFields) {
              if (f in (rawData as Record<string, unknown>)) {
                kept[f] = (rawData as Record<string, unknown>)[f];
              }
            }
          }
          const category: CanonicalErrorCode =
            rule?.category ??
            (response.status === 401 || response.status === 403
              ? "UNAUTHORIZED"
              : response.status === 404
                ? "NOT_FOUND"
                : response.status === 409
                  ? "CONFLICT"
                  : response.status === 429
                    ? "RATE_LIMITED"
                    : "UNAVAILABLE");

          throw new NiceProError({
            code: category,
            message: `Remote HTTP ${response.status} on ${invocation.operationId}`,
            retryable: isReadOnly && (response.status === 429 || response.status >= 500),
            details: {
              remoteStatus: response.status,
              ...(rule?.reason ? { reason: rule.reason } : {}),
              ...kept,
            },
          });
        }

        const extracted = op.responsePointer
          ? resolveJsonPointer(rawData, op.responsePointer)
          : rawData;

        return {
          status: response.status,
          data: extracted as T,
        };
      } catch (err) {
        lastErr = err;
        if (err instanceof NiceProError) {
          if (!err.retryable || attempt >= maxAttempts) throw err;
          continue;
        }
        const isAbort = err instanceof Error && err.name === "AbortError";
        if (isAbort || controller.signal.aborted) {
          const timeoutErr = new NiceProError({
            code: isReadOnly ? "TIMEOUT" : "COMMIT_UNKNOWN",
            message: isReadOnly
              ? `HTTP read timed out on ${invocation.operationId}`
              : `HTTP write timed out on ${invocation.operationId}; remote commit status unknown`,
            retryable: isReadOnly,
            cause: err,
          });
          if (!isReadOnly || attempt >= maxAttempts) throw timeoutErr;
          continue;
        }
        if (attempt >= maxAttempts) {
          throw new NiceProError({
            code: "UNAVAILABLE",
            message: `HTTP connector transport error: ${redactString(err instanceof Error ? err.message : String(err))}`,
            cause: err,
          });
        }
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onOuterAbort);
      }
    }

    throw lastErr;
  }

  public async close(): Promise<void> {
    // Stateless HTTP client
  }
}

/**
 * Bounded pagination helper with duplicate cursor cycle detection.
 */
export async function paginateConnector<T>(options: {
  readonly connector: HttpConnector;
  readonly operationId: string;
  readonly ctx: ExecutionContext;
  readonly maxPages: number;
  readonly extractItems: (data: unknown) => readonly T[];
  readonly extractNextCursor: (data: unknown) => string | null | undefined;
  readonly baseInput?: Readonly<Record<string, unknown>>;
}): Promise<{ readonly items: T[]; readonly pagesFetched: number; readonly terminatedReason: "exhausted" | "max_pages" | "duplicate_cursor" }> {
  const seenCursors = new Set<string>();
  const items: T[] = [];
  let cursor: string | undefined;
  let pagesFetched = 0;

  while (pagesFetched < options.maxPages) {
    const res = await options.connector.invoke(
      {
        operationId: options.operationId,
        input: {
          ...(options.baseInput ?? {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
      },
      options.ctx,
    );
    pagesFetched++;
    items.push(...options.extractItems(res.data));
    const next = options.extractNextCursor(res.data);
    if (!next) {
      return { items, pagesFetched, terminatedReason: "exhausted" };
    }
    if (seenCursors.has(next)) {
      return { items, pagesFetched, terminatedReason: "duplicate_cursor" };
    }
    seenCursors.add(next);
    cursor = next;
  }

  return { items, pagesFetched, terminatedReason: "max_pages" };
}
