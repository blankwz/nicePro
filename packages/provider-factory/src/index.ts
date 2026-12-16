import {
  NiceProError,
  parseSecretRef,
  redactString,
  type ConnectorDescription,
  type HttpConnector,
  type ProviderDescription,
  type SqlProvider,
} from "@nicepro/core";
import type { SecretResolver } from "@nicepro/config";
import {
  StandardHttpConnector,
  type HttpConnectorOperationSpec,
} from "@nicepro/connector-http";
import { SqliteProvider, type SqliteProviderOptions } from "@nicepro/provider-sqlite";
import { PostgresProvider, type PostgresProviderOptions } from "@nicepro/provider-postgres";
import { LibSqlProvider, type LibSqlProviderOptions } from "@nicepro/provider-libsql";
import { D1RestProvider, type D1RestProviderOptions } from "@nicepro/provider-d1";

export type ConnectionParamValue = string | number | boolean;

export interface ProfileConnectionSpec {
  readonly id: string;
  readonly appId?: string;
  readonly kind: "sql" | "http";
  readonly provider: "sqlite" | "postgres" | "libsql" | "d1" | "http";
  readonly transport?: string;
  readonly datasetId: string;
  readonly connection?: Readonly<Record<string, ConnectionParamValue>>;
  readonly secretRef?: string;
  readonly secretRefs?: Readonly<Record<string, string>>;
}

const SENSITIVE_CONNECTION_KEY_PATTERN =
  /(password|passwd|secret|token|dsn|connection[_-]?string|credential|api[_-]?key|private[_-]?key|authorization)/i;

const EMBEDDED_CREDENTIAL_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/i;
const BEARER_VALUE_PATTERN = /^\s*Bearer\s+\S+/i;

/**
 * Rejects any sensitive key names or embedded credentials placed inside non-secret `connection` parameters.
 */
export function assertSafeConnectionParams(
  connection?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, ConnectionParamValue>> | undefined {
  if (connection === undefined) return undefined;
  if (connection === null || typeof connection !== "object" || Array.isArray(connection)) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "Profile connection must be a plain key-value object",
    });
  }
  const clean: Record<string, ConnectionParamValue> = {};
  for (const [key, val] of Object.entries(connection)) {
    if (SENSITIVE_CONNECTION_KEY_PATTERN.test(key)) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Sensitive key "${key}" is not allowed in connection; use secretRefs with env:/binding:/secret: instead`,
        details: { field: `connection.${key}` },
      });
    }
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Connection parameter "${key}" must be a string, number, or boolean`,
        details: { field: `connection.${key}` },
      });
    }
    if (
      typeof val === "string" &&
      (EMBEDDED_CREDENTIAL_PATTERN.test(val) || BEARER_VALUE_PATTERN.test(val))
    ) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Connection parameter "${key}" appears to contain inline credentials; use secretRefs instead`,
        details: { field: `connection.${key}` },
      });
    }
    clean[key] = val;
  }
  return clean;
}

/**
 * Validates all entries in `secretRefs` use allowed SecretRef syntax (`env:`, `binding:`, `secret:`).
 */
export function assertValidSecretRefs(
  secretRefs?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> | undefined {
  if (secretRefs === undefined) return undefined;
  if (secretRefs === null || typeof secretRefs !== "object" || Array.isArray(secretRefs)) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "Profile secretRefs must be a plain key-value object",
    });
  }
  const clean: Record<string, string> = {};
  for (const [key, val] of Object.entries(secretRefs)) {
    if (typeof val !== "string") {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `secretRefs.${key} must be a SecretRef string`,
        details: { field: `secretRefs.${key}` },
      });
    }
    parseSecretRef(val);
    clean[key] = val;
  }
  return clean;
}

function getStringParam(
  conn: Readonly<Record<string, ConnectionParamValue>> | undefined,
  key: string,
): string | undefined {
  const val = conn?.[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function getNumberParam(
  conn: Readonly<Record<string, ConnectionParamValue>> | undefined,
  key: string,
): number | undefined {
  const val = conn?.[key];
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim().length > 0) {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function getBooleanParam(
  conn: Readonly<Record<string, ConnectionParamValue>> | undefined,
  key: string,
): boolean | undefined {
  const val = conn?.[key];
  if (typeof val === "boolean") return val;
  if (val === "true") return true;
  if (val === "false") return false;
  return undefined;
}

function pickSecretRef(
  profile: ProfileConnectionSpec,
  keys: readonly string[],
  fallbackToLegacy = true,
): string | undefined {
  for (const k of keys) {
    const ref = profile.secretRefs?.[k];
    if (ref && ref.trim().length > 0) return ref.trim();
  }
  if (fallbackToLegacy && profile.secretRef && profile.secretRef.trim().length > 0) {
    return profile.secretRef.trim();
  }
  return undefined;
}

function redactError(err: unknown, fallbackMessage: string): NiceProError {
  if (err instanceof NiceProError) {
    return new NiceProError({
      code: err.code,
      message: redactString(err.message),
      retryable: err.retryable,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  const msg = err instanceof Error ? redactString(err.message) : redactString(String(err));
  return new NiceProError({
    code: "INTERNAL_ERROR",
    message: msg || fallbackMessage,
  });
}

/**
 * Instantiates a real Node SqlProvider from a ManagedProfile / ProfileConnectionSpec.
 * - sqlite -> SqliteProvider
 * - postgres -> PostgresProvider
 * - libsql -> LibSqlProvider (remote-only guard enforced)
 * - d1 + rest/d1-rest -> D1RestProvider
 * - d1 + binding/d1-binding -> throws UNSUPPORTED_CAPABILITY
 * - http -> throws VALIDATION_ERROR (use createHttpConnectorFromProfile)
 */
export async function createSqlProviderFromProfile(
  profile: ProfileConnectionSpec,
  secretResolver: SecretResolver,
): Promise<SqlProvider> {
  const conn = assertSafeConnectionParams(profile.connection);
  assertValidSecretRefs(profile.secretRefs);

  if (profile.kind === "http" || profile.provider === "http") {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message:
        "HTTP connector profiles cannot be created as a SqlProvider; use createHttpConnectorFromProfile instead",
      details: { profileId: profile.id, provider: profile.provider },
    });
  }

  const backendId = getStringParam(conn, "backendId") ?? `${profile.provider}:${profile.id}`;
  const datasetId = profile.datasetId;

  try {
    switch (profile.provider) {
      case "sqlite": {
        let filePath = getStringParam(conn, "filePath") ?? getStringParam(conn, "file");
        if (!filePath) {
          const ref = pickSecretRef(profile, ["filePath", "file"], true);
          if (ref) {
            filePath = secretResolver.resolve(ref);
          }
        }
        if (!filePath) {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `SQLite profile "${profile.id}" requires connection.filePath`,
            details: { profileId: profile.id, missing: "connection.filePath" },
          });
        }
        const journalModeRaw = getStringParam(conn, "journalMode");
        const journalMode =
          journalModeRaw === "WAL" || journalModeRaw === "DELETE" || journalModeRaw === "TRUNCATE"
            ? journalModeRaw
            : undefined;
        const foreignKeys = getBooleanParam(conn, "foreignKeys");
        const busyTimeoutMs = getNumberParam(conn, "busyTimeoutMs");
        const opts: SqliteProviderOptions = {
          filePath,
          backendId,
          datasetId,
          ...(journalMode !== undefined ? { journalMode } : {}),
          ...(foreignKeys !== undefined ? { foreignKeys } : {}),
          ...(busyTimeoutMs !== undefined ? { busyTimeoutMs } : {}),
        };
        return new SqliteProvider(opts);
      }

      case "postgres": {
        const dsnRef = pickSecretRef(profile, ["connectionString", "dsn"], true);
        if (!dsnRef) {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `PostgreSQL profile "${profile.id}" requires secretRefs.connectionString (or secretRef)`,
            details: { profileId: profile.id, missing: "secretRefs.connectionString" },
          });
        }
        const connectionString = secretResolver.resolve(dsnRef);
        const sslModeRaw = getStringParam(conn, "sslMode");
        const sslMode =
          sslModeRaw === "disable" || sslModeRaw === "require" || sslModeRaw === "verify-full"
            ? sslModeRaw
            : undefined;
        const poolMax = getNumberParam(conn, "poolMax");
        const connectionTimeoutMs = getNumberParam(conn, "connectionTimeoutMs");
        const statementTimeoutMs = getNumberParam(conn, "statementTimeoutMs");
        const opts: PostgresProviderOptions = {
          connectionString,
          backendId,
          datasetId,
          ...(sslMode !== undefined ? { sslMode } : {}),
          ...(poolMax !== undefined ? { poolMax } : {}),
          ...(connectionTimeoutMs !== undefined ? { connectionTimeoutMs } : {}),
          ...(statementTimeoutMs !== undefined ? { statementTimeoutMs } : {}),
        };
        return new PostgresProvider(opts);
      }

      case "libsql": {
        let url = getStringParam(conn, "url");
        if (!url) {
          const urlRef = pickSecretRef(profile, ["url"], false);
          if (urlRef) url = secretResolver.resolve(urlRef);
        }
        if (!url) {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `libSQL profile "${profile.id}" requires connection.url`,
            details: { profileId: profile.id, missing: "connection.url" },
          });
        }
        const authTokenRef = pickSecretRef(profile, ["authToken", "token"], true);
        const authToken =
          authTokenRef && secretResolver.has(authTokenRef)
            ? secretResolver.resolve(authTokenRef)
            : authTokenRef && profile.secretRefs?.authToken
              ? secretResolver.resolve(authTokenRef)
              : undefined;
        const batchModeRaw = getStringParam(conn, "batchMode");
        const batchMode =
          batchModeRaw === "write" || batchModeRaw === "read" || batchModeRaw === "deferred"
            ? batchModeRaw
            : undefined;
        const opts: LibSqlProviderOptions = {
          url,
          backendId,
          datasetId,
          ...(authToken !== undefined ? { authToken } : {}),
          ...(batchMode !== undefined ? { batchMode } : {}),
        };
        return new LibSqlProvider(opts);
      }

      case "d1": {
        const transport = (profile.transport ?? "binding").toLowerCase();
        if (transport === "binding" || transport === "d1-binding") {
          throw new NiceProError({
            code: "UNSUPPORTED_CAPABILITY",
            message:
              "Cloudflare D1 Binding can only be injected inside Cloudflare Workers runtime; use d1-rest transport in Node or deploy to Workers",
            details: { profileId: profile.id, provider: "d1", transport },
          });
        }
        if (transport !== "rest" && transport !== "d1-rest") {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `Unsupported D1 transport "${transport}"; expected "rest" / "d1-rest" or "binding" / "d1-binding"`,
            details: { profileId: profile.id, transport },
          });
        }
        const accountId =
          getStringParam(conn, "accountId") ??
          (profile.secretRefs?.accountId ? secretResolver.resolve(profile.secretRefs.accountId) : undefined);
        const databaseId =
          getStringParam(conn, "databaseId") ??
          (profile.secretRefs?.databaseId ? secretResolver.resolve(profile.secretRefs.databaseId) : undefined);
        const apiTokenRef = pickSecretRef(profile, ["apiToken", "token"], true);
        if (!accountId || !databaseId || !apiTokenRef) {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `D1 REST profile "${profile.id}" requires connection.accountId, connection.databaseId, and secretRefs.apiToken`,
            details: { profileId: profile.id },
          });
        }
        const apiToken = secretResolver.resolve(apiTokenRef);
        const baseUrl = getStringParam(conn, "baseUrl");
        const timeoutMs = getNumberParam(conn, "timeoutMs");
        const opts: D1RestProviderOptions = {
          accountId,
          databaseId,
          apiToken,
          backendId,
          datasetId,
          ...(baseUrl !== undefined ? { baseUrl } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
        return new D1RestProvider(opts);
      }

      default:
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Unsupported SQL provider "${String(profile.provider)}"`,
        });
    }
  } catch (err) {
    throw redactError(err, `Failed to create SQL provider for profile "${profile.id}"`);
  }
}

export interface CreateHttpConnectorFromProfileOptions {
  readonly operations: Readonly<Record<string, HttpConnectorOperationSpec>>;
  readonly allowedHosts?: readonly string[];
  readonly fetchFn?: typeof fetch;
}

/**
 * Instantiates a StandardHttpConnector from an HTTP connector profile.
 */
export async function createHttpConnectorFromProfile(
  profile: ProfileConnectionSpec,
  secretResolver: SecretResolver,
  options: CreateHttpConnectorFromProfileOptions,
): Promise<HttpConnector> {
  const conn = assertSafeConnectionParams(profile.connection);
  assertValidSecretRefs(profile.secretRefs);

  if (profile.kind !== "http" || profile.provider !== "http") {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Profile "${profile.id}" is not an HTTP connector profile`,
      details: { profileId: profile.id, kind: profile.kind, provider: profile.provider },
    });
  }

  const baseUrl = getStringParam(conn, "baseUrl") ?? getStringParam(conn, "url");
  if (!baseUrl) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `HTTP connector profile "${profile.id}" requires connection.baseUrl`,
      details: { profileId: profile.id, missing: "connection.baseUrl" },
    });
  }

  const allowedHostsFromConn = getStringParam(conn, "allowedHosts")
    ?.split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  const allowedHosts = options.allowedHosts ?? allowedHostsFromConn;
  const timeoutMs = getNumberParam(conn, "timeoutMs");

  let auth:
    | { readonly type: "none" }
    | { readonly type: "bearer"; readonly token: string }
    | { readonly type: "header"; readonly headerName: string; readonly token: string } = {
    type: "none",
  };
  const tokenRef = pickSecretRef(profile, ["bearerToken", "authToken", "apiToken", "token"], true);
  if (tokenRef) {
    const token = secretResolver.resolve(tokenRef);
    const authHeaderName = getStringParam(conn, "authHeaderName");
    auth = authHeaderName
      ? { type: "header", headerName: authHeaderName, token }
      : { type: "bearer", token };
  }

  try {
    return new StandardHttpConnector({
      connectorId: profile.id,
      baseUrl,
      runtime: "node",
      ...(allowedHosts && allowedHosts.length > 0 ? { allowedHosts } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      auth,
      operations: options.operations,
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });
  } catch (err) {
    throw redactError(err, `Failed to create HTTP connector for profile "${profile.id}"`);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new NiceProError({
              code: "TIMEOUT",
              message: `${label} timed out after ${timeoutMs}ms`,
              retryable: false,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface DiagnoseProfileOptions {
  readonly timeoutMs?: number;
  readonly httpOperations?: Readonly<Record<string, HttpConnectorOperationSpec>>;
  readonly fetchFn?: typeof fetch;
}

/**
 * Temporarily opens a real connection for `profile`, executes `describe()`,
 * enforces a timeout (default 10s), and always closes the connection afterwards.
 */
export async function diagnoseProfileWithFactory(
  profile: ProfileConnectionSpec,
  secretResolver: SecretResolver,
  options: DiagnoseProfileOptions = {},
): Promise<ProviderDescription | ConnectorDescription> {
  const timeoutMs = options.timeoutMs ?? 10_000;

  if (profile.kind === "http" || profile.provider === "http") {
    const connector = await createHttpConnectorFromProfile(profile, secretResolver, {
      operations: options.httpOperations ?? {},
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    });
    try {
      return await withTimeout(connector.describe(), timeoutMs, `HTTP profile "${profile.id}" diagnosis`);
    } catch (err) {
      throw redactError(err, `HTTP profile "${profile.id}" diagnosis failed`);
    } finally {
      await connector.close().catch(() => undefined);
    }
  }

  const provider = await createSqlProviderFromProfile(profile, secretResolver);
  try {
    const desc = await withTimeout(
      provider.describe(),
      timeoutMs,
      `SQL profile "${profile.id}" diagnosis`,
    );
    if (profile.provider === "d1") {
      await withTimeout(
        provider.execute(
          { sql: "SELECT 1 AS ok", params: [], operationId: "diagnose.ping", readOnly: true },
          {
            appId: profile.appId ?? "nicepro",
            profileId: profile.id,
            profileRevision: "diagnose",
            requestId: `diag-${Date.now()}`,
            principal: { id: "nicepro-diagnose", scopes: ["nicepro.admin", "read"] },
            signal: new AbortController().signal,
          },
        ),
        timeoutMs,
        `D1 REST profile "${profile.id}" connectivity probe`,
      );
    }
    return desc;
  } catch (err) {
    throw redactError(err, `SQL profile "${profile.id}" diagnosis failed`);
  } finally {
    await provider.close().catch(() => undefined);
  }
}
