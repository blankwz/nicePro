import type { CapabilityMatrix } from "./capabilities.js";
import { NiceProError } from "./errors.js";

export const SPEC_VERSION = "nicepro/v1alpha1" as const;

export const LOGICAL_TYPES = [
  "text",
  "id",
  "int32",
  "int64",
  "decimal",
  "boolean",
  "json",
  "bytes",
  "instant",
  "date",
  "local_datetime",
] as const;

export type LogicalType = (typeof LOGICAL_TYPES)[number];

export const SQL_PROVIDERS = ["sqlite", "postgres", "libsql", "d1"] as const;
export type SqlProviderType = (typeof SQL_PROVIDERS)[number];

export const SQL_TRANSPORTS = [
  "native-file",
  "tcp",
  "http-remote",
  "d1-binding",
  "d1-rest",
] as const;
export type SqlTransport = (typeof SQL_TRANSPORTS)[number];

export const RUNTIME_KINDS = ["node", "workers"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

export const OPERATION_ID_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9-]*$/;

export function isValidOperationId(value: string): boolean {
  return OPERATION_ID_PATTERN.test(value);
}

export type SecretRefKind = "env" | "binding" | "secret";

export interface ParsedSecretRef {
  readonly kind: SecretRefKind;
  readonly key: string;
  readonly raw: string;
}

const SECRET_REF_PATTERN = /^(env|binding|secret):([A-Za-z_][A-Za-z0-9_.-]{0,127})$/;

export function parseSecretRef(raw: string): ParsedSecretRef {
  const match = SECRET_REF_PATTERN.exec(raw);
  if (!match || !match[1] || !match[2]) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Invalid secretRef syntax: expected env:NAME, binding:NAME, or secret:NAME`,
      details: { hint: "Only env:, binding:, and secret: references are permitted" },
    });
  }
  const kind = match[1] as SecretRefKind;
  const key = match[2];
  if (key.includes("..")) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "Invalid secretRef key: path traversal sequence is not allowed",
    });
  }
  return { kind, key, raw };
}

export interface Principal {
  readonly id: string;
  readonly scopes: readonly string[];
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface ExecutionContext {
  readonly appId: string;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly requestId: string;
  readonly principal: Principal;
  readonly signal: AbortSignal;
}

export interface TypedParameter {
  readonly name?: string;
  readonly type: LogicalType;
  readonly value: unknown;
}

export interface BoundStatement {
  readonly sql: string;
  readonly params: readonly TypedParameter[];
  readonly operationId: string;
  readonly readOnly: boolean;
  readonly expectedRowCount?: "any" | "one" | "at_least_one" | "zero_or_one";
}

export interface QueryResult<T = Record<string, unknown>> {
  readonly rows: T[];
  readonly affectedRows: number;
  readonly lastInsertId?: string;
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface ProviderDescription {
  readonly kind: "sql";
  readonly provider: SqlProviderType;
  readonly transport: SqlTransport;
  readonly runtime: RuntimeKind;
  readonly version: string;
  readonly schemaVersion: string | null;
  readonly backendId: string;
  readonly datasetId: string;
  readonly capabilities: CapabilityMatrix;
}

export interface ConnectorDescription {
  readonly kind: "http";
  readonly connectorId: string;
  readonly runtime: RuntimeKind;
  readonly version: string;
  readonly capabilities: CapabilityMatrix;
}

export interface SqlProvider {
  describe(): Promise<ProviderDescription>;
  execute<T = Record<string, unknown>>(
    statement: BoundStatement,
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>>;
  atomicBatch<T = Record<string, unknown>>(
    statements: readonly BoundStatement[],
    ctx: ExecutionContext,
  ): Promise<QueryResult<T>[]>;
  close(): Promise<void>;
}

export interface ConnectorInvocation {
  readonly operationId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly idempotencyKey?: string;
}

export interface ConnectorResponse<T = unknown> {
  readonly status: number;
  readonly data: T;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface HttpConnector {
  describe(): Promise<ConnectorDescription>;
  invoke<T = unknown>(
    invocation: ConnectorInvocation,
    ctx: ExecutionContext,
  ): Promise<ConnectorResponse<T>>;
  close(): Promise<void>;
}
