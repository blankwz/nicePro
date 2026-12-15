import { NiceProError, type LogicalType, type TypedParameter } from "@nicepro/core";

export type SqlDialectFamily = "sqlite-family" | "postgres";

export interface FieldDefinition {
  readonly name: string;
  readonly type: LogicalType;
  readonly column?: string;
  readonly required?: boolean;
  readonly writable?: boolean;
  readonly readable?: boolean;
  readonly filterable?: boolean;
  readonly sortable?: boolean;
  readonly unique?: boolean;
  readonly defaultValue?: unknown;
  readonly generated?: "uuid" | "now";
  readonly nullable?: boolean;
}

export interface EntityDefinition {
  readonly name: string;
  readonly table: string;
  readonly primaryKey: string;
  readonly softDeleteField?: string;
  readonly revisionColumn?: string;
  readonly fields: Readonly<Record<string, FieldDefinition>>;
}

export type FilterOperator =
  | "eq"
  | "ne"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "isNull"
  | "contains"
  | "prefix";

export interface FilterCondition {
  readonly field: string;
  readonly op: FilterOperator;
  readonly value?: unknown;
}

export interface SortSpec {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

export interface CursorPayload {
  readonly appId: string;
  readonly profileRevision: string;
  readonly entity: string;
  readonly sortKey: string;
  readonly filterKey: string;
  readonly offset: number;
}

export function encodeCursor(payload: CursorPayload): string {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeCursor(
  cursor: string,
  expected: { appId: string; profileRevision: string; entity: string; sortKey: string; filterKey: string },
): CursorPayload {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((cursor.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as CursorPayload;
    if (
      parsed.appId !== expected.appId ||
      parsed.profileRevision !== expected.profileRevision ||
      parsed.entity !== expected.entity ||
      parsed.sortKey !== expected.sortKey ||
      parsed.filterKey !== expected.filterKey ||
      typeof parsed.offset !== "number" ||
      parsed.offset < 0
    ) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: "Pagination cursor does not match current application, profile revision, or query",
        details: { reason: "cursor-scope-mismatch" },
      });
    }
    return parsed;
  } catch (err) {
    if (err instanceof NiceProError) throw err;
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "Invalid pagination cursor",
      details: { reason: "cursor-malformed" },
    });
  }
}

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export function assertSafeIdentifier(ident: string, kind: string): string {
  if (!IDENTIFIER_PATTERN.test(ident)) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Unsafe SQL ${kind} identifier "${ident}"`,
    });
  }
  return ident;
}

export function quoteIdent(ident: string): string {
  return `"${assertSafeIdentifier(ident, "column/table")}"`;
}

export function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function normalizeInputValue(type: LogicalType, value: unknown, fieldName: string): unknown {
  if (value === null) return null;
  switch (type) {
    case "text":
    case "id":
    case "instant":
    case "date":
    case "local_datetime":
      if (typeof value !== "string") {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${fieldName}" expects string (${type})`,
        });
      }
      return value;
    case "int32":
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < -2147483648 ||
        value > 2147483647
      ) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${fieldName}" must be a valid int32 integer`,
        });
      }
      return value;
    case "int64": {
      const str = typeof value === "bigint" ? value.toString() : typeof value === "string" ? value : null;
      if (str === null || !/^-?\d+$/.test(str)) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${fieldName}" (int64) must be a decimal integer string`,
        });
      }
      const bi = BigInt(str);
      if (bi < -9223372036854775808n || bi > 9223372036854775807n) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${fieldName}" exceeds signed int64 range`,
        });
      }
      return str;
    }
    case "decimal": {
      if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value)) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${fieldName}" (decimal) must be a decimal string`,
        });
      }
      return value;
    }
    case "boolean":
      if (typeof value !== "boolean") {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${fieldName}" must be a boolean`,
        });
      }
      return value;
    case "json":
      return value;
    case "bytes":
      if (value instanceof Uint8Array) return value;
      if (typeof value === "string") return value;
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Field "${fieldName}" (bytes) must be Uint8Array or base64 string`,
      });
  }
}

export function decodeOutputValue(type: LogicalType, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "boolean":
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      if (typeof value === "string") return value === "true" || value === "1";
      return Boolean(value);
    case "json":
      if (typeof value === "string") {
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      }
      return value;
    case "int64":
      return typeof value === "bigint" ? value.toString() : String(value);
    case "decimal":
      return String(value);
    case "int32":
      return typeof value === "number" ? value : Number(value);
    case "instant":
      return value instanceof Date ? value.toISOString() : String(value);
    case "bytes":
      if (value instanceof Uint8Array) return value;
      return value;
    default:
      return value;
  }
}

export class ParameterCollector {
  private readonly params: TypedParameter[] = [];
  constructor(private readonly dialect: SqlDialectFamily) {}

  public add(type: LogicalType, value: unknown, name?: string): string {
    this.params.push(name !== undefined ? { name, type, value } : { type, value });
    return this.dialect === "postgres" ? `$${this.params.length}` : "?";
  }

  public all(): readonly TypedParameter[] {
    return this.params;
  }
}
