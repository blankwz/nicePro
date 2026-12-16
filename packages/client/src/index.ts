export interface NiceProClientErrorDetails {
  readonly [key: string]: unknown;
}

export class NiceProClientError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly details?: NiceProClientErrorDetails;

  constructor(options: {
    readonly code: string;
    readonly status: number;
    readonly message: string;
    readonly details?: NiceProClientErrorDetails;
  }) {
    super(options.message);
    this.name = "NiceProClientError";
    this.code = options.code;
    this.status = options.status;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export interface ClientRequestOptions {
  readonly params?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: unknown;
  readonly ifMatch?: string;
  readonly idempotencyKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ClientResponse<T> {
  readonly status: number;
  readonly data: T;
  readonly etag?: string;
  readonly headers: Headers;
}

export interface CreateClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly fetchFn?: typeof fetch;
}

export interface NiceProClient {
  request<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD",
    pathTemplate: string,
    options?: ClientRequestOptions,
  ): Promise<ClientResponse<T>>;
  get<T = unknown>(pathTemplate: string, options?: ClientRequestOptions): Promise<ClientResponse<T>>;
  post<T = unknown>(pathTemplate: string, options?: ClientRequestOptions): Promise<ClientResponse<T>>;
  put<T = unknown>(pathTemplate: string, options?: ClientRequestOptions): Promise<ClientResponse<T>>;
  patch<T = unknown>(pathTemplate: string, options?: ClientRequestOptions): Promise<ClientResponse<T>>;
  delete<T = unknown>(pathTemplate: string, options?: ClientRequestOptions): Promise<ClientResponse<T>>;
}

function interpolatePath(
  pathTemplate: string,
  params?: Readonly<Record<string, string>>,
): string {
  if (!params) return pathTemplate;
  return pathTemplate.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, key: string) => {
    const val = params[key];
    if (val === undefined) {
      throw new NiceProClientError({
        code: "VALIDATION_ERROR",
        status: 400,
        message: `Missing required path parameter ":${key}" for "${pathTemplate}"`,
      });
    }
    return encodeURIComponent(val);
  });
}

function buildUrl(
  baseUrl: string,
  pathTemplate: string,
  params?: Readonly<Record<string, string>>,
  query?: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const resolvedPath = interpolatePath(pathTemplate, params);
  const fullPath = resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`;
  const url = new URL(`${cleanBase}${fullPath}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}

export function createClient(options: CreateClientOptions): NiceProClient {
  const fetchFn = options.fetchFn ?? fetch;

  async function request<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD",
    pathTemplate: string,
    reqOpts: ClientRequestOptions = {},
  ): Promise<ClientResponse<T>> {
    const url = buildUrl(options.baseUrl, pathTemplate, reqOpts.params, reqOpts.query);
    const headers = new Headers(options.defaultHeaders);
    if (options.token) {
      headers.set(
        "Authorization",
        options.token.startsWith("Bearer ") ? options.token : `Bearer ${options.token}`,
      );
    }
    if (reqOpts.ifMatch !== undefined) {
      headers.set("If-Match", reqOpts.ifMatch);
    }
    if (reqOpts.idempotencyKey !== undefined) {
      headers.set("Idempotency-Key", reqOpts.idempotencyKey);
    }
    if (reqOpts.headers) {
      for (const [k, v] of Object.entries(reqOpts.headers)) {
        headers.set(k, v);
      }
    }

    let bodyInit: string | undefined;
    if (reqOpts.body !== undefined && method !== "GET" && method !== "HEAD") {
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      bodyInit = typeof reqOpts.body === "string" ? reqOpts.body : JSON.stringify(reqOpts.body);
    }

    const res = await fetchFn(url, {
      method,
      headers,
      ...(bodyInit !== undefined ? { body: bodyInit } : {}),
      ...(reqOpts.signal ? { signal: reqOpts.signal } : {}),
    });

    const contentType = res.headers.get("content-type") ?? "";
    let parsed: unknown = undefined;
    if (res.status !== 204 && method !== "HEAD") {
      if (contentType.includes("application/json")) {
        const text = await res.text();
        parsed = text.trim().length > 0 ? JSON.parse(text) : undefined;
      } else {
        parsed = await res.text();
      }
    }

    if (!res.ok) {
      const errObj =
        parsed && typeof parsed === "object" && "error" in parsed
          ? (parsed as { error?: { code?: string; message?: string; details?: NiceProClientErrorDetails } }).error
          : undefined;
      const errMessage =
        typeof errObj?.message === "string"
          ? errObj.message
          : parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
            ? String((parsed as { error?: unknown }).error)
            : `HTTP ${res.status} ${res.statusText}`;
      const errCode =
        typeof errObj?.code === "string"
          ? errObj.code
          : res.status === 401
            ? "UNAUTHORIZED"
            : res.status === 404
              ? "NOT_FOUND"
              : res.status === 409
                ? "CONFLICT"
                : "HTTP_ERROR";
      throw new NiceProClientError({
        code: errCode,
        status: res.status,
        message: errMessage,
        ...(errObj?.details ? { details: errObj.details } : {}),
      });
    }

    const etag = res.headers.get("etag") ?? undefined;
    return {
      status: res.status,
      data: parsed as T,
      ...(etag !== undefined ? { etag } : {}),
      headers: res.headers,
    };
  }

  return {
    request,
    get: (p, o) => request("GET", p, o),
    post: (p, o) => request("POST", p, o),
    put: (p, o) => request("PUT", p, o),
    patch: (p, o) => request("PATCH", p, o),
    delete: (p, o) => request("DELETE", p, o),
  };
}
