import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AjvModule, { type ErrorObject, type Options, type ValidateFunction } from "ajv";
import YAML from "yaml";
import { isValidOperationId, parseSecretRef } from "@nicepro/core";
import { extractNamedSqlParams } from "./sql-params.js";

interface AjvLike {
  compile(schema: Record<string, unknown>): ValidateFunction;
}
type AjvConstructor = new (options?: Options) => AjvLike;

// Handle Ajv ESM/CJS default export interop cleanly under NodeNext
const AjvCtor: AjvConstructor =
  (AjvModule as unknown as { default?: AjvConstructor }).default ??
  (AjvModule as unknown as AjvConstructor);

export type ConfigKind =
  | "ApplicationDefinition"
  | "DeploymentProfiles"
  | "ConnectorDefinition"
  | "QueryPack"
  | "DeploymentConfig";

export type ValidationMode = "runtime" | "draft";

export interface ConfigDiagnostic {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly kind?: ConfigKind;
  readonly errors: readonly ConfigDiagnostic[];
  readonly warnings: readonly ConfigDiagnostic[];
}

export interface ValidateOptions {
  readonly mode?: ValidationMode;
}

const SCHEMA_FILES: Record<ConfigKind, string> = {
  ApplicationDefinition: "application.schema.json",
  DeploymentProfiles: "profiles.schema.json",
  ConnectorDefinition: "connector.schema.json",
  QueryPack: "query-pack.schema.json",
  DeploymentConfig: "deploy.schema.json",
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = path.resolve(__dirname, "../schemas");

let cachedValidators: Record<ConfigKind, ValidateFunction> | null = null;

function getValidators(): Record<ConfigKind, ValidateFunction> {
  if (cachedValidators) return cachedValidators;
  const ajv = new AjvCtor({ allErrors: true, strict: false });
  const map = {} as Record<ConfigKind, ValidateFunction>;
  for (const [kind, filename] of Object.entries(SCHEMA_FILES) as Array<[ConfigKind, string]>) {
    const raw = fs.readFileSync(path.join(SCHEMAS_DIR, filename), "utf8");
    const schema = JSON.parse(raw) as Record<string, unknown>;
    map[kind] = ajv.compile(schema);
  }
  cachedValidators = map;
  return map;
}

function formatAjvError(err: ErrorObject): ConfigDiagnostic {
  const basePath = err.instancePath || "/";
  if (err.keyword === "additionalProperties") {
    const extra = (err.params as { additionalProperty?: string }).additionalProperty;
    return {
      path: extra ? `${basePath === "/" ? "" : basePath}/${extra}` : basePath,
      code: "UNKNOWN_FIELD",
      message: `Unknown property "${extra ?? ""}" is not allowed`,
    };
  }
  if (err.keyword === "required") {
    const missing = (err.params as { missingProperty?: string }).missingProperty;
    return {
      path: missing ? `${basePath === "/" ? "" : basePath}/${missing}` : basePath,
      code: "MISSING_REQUIRED_FIELD",
      message: `Missing required property "${missing ?? ""}"`,
    };
  }
  return {
    path: basePath,
    code: `SCHEMA_${err.keyword.toUpperCase()}`,
    message: err.message ?? "Schema validation failed",
  };
}

export function parseYamlConfig(yamlContent: string): unknown {
  return YAML.parse(yamlContent);
}

function validateApplicationSemantics(
  doc: Record<string, unknown>,
  mode: ValidationMode,
  errors: ConfigDiagnostic[],
  warnings: ConfigDiagnostic[],
): void {
  const metadata = doc.metadata as Record<string, unknown> | undefined;
  if (metadata?.stage === "design-only") {
    const diag: ConfigDiagnostic = {
      path: "/metadata/stage",
      code: "DESIGN_ONLY_DRAFT",
      message: "Configuration is marked stage=design-only and cannot be used as runtime config",
    };
    if (mode === "runtime") errors.push(diag);
    else warnings.push(diag);
  }

  const entities = (doc.entities as Record<string, Record<string, unknown>> | undefined) ?? {};
  for (const [entityName, entity] of Object.entries(entities)) {
    if (typeof entity.schemaFrom === "string") {
      const diag: ConfigDiagnostic = {
        path: `/entities/${entityName}/schemaFrom`,
        code: "UNEXPANDED_SCHEMA_REF",
        message: `Entity "${entityName}" uses unexpanded schemaFrom="${entity.schemaFrom}"`,
      };
      if (mode === "runtime") errors.push(diag);
      else warnings.push(diag);
    }
    const relations = entity.relations as Record<string, Record<string, unknown>> | undefined;
    if (relations) {
      for (const [relName, rel] of Object.entries(relations)) {
        const target = rel.target;
        if (typeof target === "string" && !(target in entities)) {
          errors.push({
            path: `/entities/${entityName}/relations/${relName}/target`,
            code: "UNKNOWN_ENTITY_REF",
            message: `Relation target entity "${target}" does not exist`,
          });
        }
      }
    }
  }

  const plugins = new Set(Array.isArray(doc.plugins) ? (doc.plugins as string[]) : []);
  const operations = (doc.operations as Record<string, Record<string, unknown>> | undefined) ?? {};

  for (const [opId, op] of Object.entries(operations)) {
    if (!isValidOperationId(opId)) {
      errors.push({
        path: `/operations/${opId}`,
        code: "INVALID_OPERATION_ID",
        message: `Operation ID "${opId}" must match <resource>.<action> pattern`,
      });
    }
    const hasImpl =
      typeof op.template === "string" ||
      typeof op.query === "string" ||
      typeof op.handler === "string";
    if (!hasImpl) {
      errors.push({
        path: `/operations/${opId}`,
        code: "MISSING_OPERATION_TARGET",
        message: `Operation "${opId}" must declare one of template, query, or handler`,
      });
    }
    if (typeof op.entity === "string" && !(op.entity in entities)) {
      errors.push({
        path: `/operations/${opId}/entity`,
        code: "UNKNOWN_ENTITY_REF",
        message: `Operation "${opId}" references unknown entity "${op.entity}"`,
      });
    }
    if (typeof op.handler === "string" && !plugins.has(op.handler)) {
      errors.push({
        path: `/operations/${opId}/handler`,
        code: "UNDECLARED_PLUGIN",
        message: `Operation "${opId}" references undeclared plugin "${op.handler}"`,
      });
    }
  }

  const routes = Array.isArray(doc.routes) ? (doc.routes as Array<Record<string, unknown>>) : [];
  routes.forEach((route, idx) => {
    const opRef = route.operation;
    if (typeof opRef === "string" && !(opRef in operations)) {
      errors.push({
        path: `/routes/${idx}/operation`,
        code: "UNKNOWN_OPERATION_REF",
        message: `Route references unknown operation "${opRef}"`,
      });
    }
    if (route.status === "planned-extension") {
      const diag: ConfigDiagnostic = {
        path: `/routes/${idx}/status`,
        code: "PLANNED_ROUTE_EXTENSION",
        message: `Route ${String(route.method)} ${String(route.path)} is marked planned-extension`,
      };
      if (mode === "runtime") errors.push(diag);
      else warnings.push(diag);
    }
  });
}

function validateProfilesSemantics(
  doc: Record<string, unknown>,
  mode: ValidationMode,
  errors: ConfigDiagnostic[],
  warnings: ConfigDiagnostic[],
): void {
  const metadata = doc.metadata as Record<string, unknown> | undefined;
  if (metadata?.stage === "design-only") {
    const diag: ConfigDiagnostic = {
      path: "/metadata/stage",
      code: "DESIGN_ONLY_DRAFT",
      message: "DeploymentProfiles is marked stage=design-only",
    };
    if (mode === "runtime") errors.push(diag);
    else warnings.push(diag);
  }

  const profiles = (doc.profiles as Record<string, Record<string, unknown>> | undefined) ?? {};
  for (const [profileId, profile] of Object.entries(profiles)) {
    const runtime = profile.runtime;
    const ds = profile.dataSource as Record<string, unknown> | undefined;
    if (!ds) continue;

    if (ds.type === "sql") {
      if (ds.provider === "sqlite" && runtime === "workers") {
        errors.push({
          path: `/profiles/${profileId}/dataSource/provider`,
          code: "UNSUPPORTED_RUNTIME_PROVIDER",
          message: "Native SQLite provider is forbidden on Workers runtime",
        });
      }
      if (ds.provider === "d1" && ds.transport === "binding" && runtime !== "workers") {
        errors.push({
          path: `/profiles/${profileId}/dataSource/transport`,
          code: "UNSUPPORTED_RUNTIME_TRANSPORT",
          message: "D1 binding transport requires runtime=workers",
        });
      }
      if (ds.provider === "libsql") {
        const opts = ds.options as Record<string, unknown> | undefined;
        if (opts && opts.requireRemote === false) {
          errors.push({
            path: `/profiles/${profileId}/dataSource/options/requireRemote`,
            code: "LIBSQL_REMOTE_REQUIRED",
            message: "libSQL profiles must keep requireRemote=true; local file: is not allowed",
          });
        }
      }
    }

    if (ds.type === "http" && typeof ds.definition === "string" && ds.definition.includes("..")) {
      errors.push({
        path: `/profiles/${profileId}/dataSource/definition`,
        code: "PATH_TRAVERSAL",
        message: "Connector definition path must not contain '..'",
      });
    }

    const fileStorage = profile.fileStorage as Record<string, unknown> | undefined;
    if (fileStorage) {
      if (fileStorage.provider === "filesystem" && runtime === "workers") {
        errors.push({
          path: `/profiles/${profileId}/fileStorage/provider`,
          code: "UNSUPPORTED_RUNTIME_STORAGE",
          message: "Filesystem storage is not supported on Workers runtime",
        });
      }
      if (fileStorage.provider === "r2" && runtime !== "workers") {
        errors.push({
          path: `/profiles/${profileId}/fileStorage/provider`,
          code: "UNSUPPORTED_RUNTIME_STORAGE",
          message: "R2 binding storage requires runtime=workers",
        });
      }
    }
  }
}

function validateConnectorSemantics(
  doc: Record<string, unknown>,
  mode: ValidationMode,
  errors: ConfigDiagnostic[],
  warnings: ConfigDiagnostic[],
): void {
  const metadata = doc.metadata as Record<string, unknown> | undefined;
  if (metadata?.stage === "design-only") {
    const diag: ConfigDiagnostic = {
      path: "/metadata/stage",
      code: "DESIGN_ONLY_DRAFT",
      message: "ConnectorDefinition is marked stage=design-only",
    };
    if (mode === "runtime") errors.push(diag);
    else warnings.push(diag);
  }

  if (typeof doc.baseUrlRef === "string") {
    try {
      parseSecretRef(doc.baseUrlRef);
    } catch {
      errors.push({
        path: "/baseUrlRef",
        code: "INVALID_SECRET_REF",
        message: "Invalid secretRef syntax in baseUrlRef",
      });
    }
  }

  const ops = (doc.operations as Record<string, unknown> | undefined) ?? {};
  for (const opId of Object.keys(ops)) {
    if (!isValidOperationId(opId)) {
      errors.push({
        path: `/operations/${opId}`,
        code: "INVALID_OPERATION_ID",
        message: `Connector operation ID "${opId}" must match <resource>.<action> pattern`,
      });
    }
  }
}

function validateQueryPackSemantics(
  doc: Record<string, unknown>,
  mode: ValidationMode,
  errors: ConfigDiagnostic[],
  warnings: ConfigDiagnostic[],
): void {
  const metadata = doc.metadata as Record<string, unknown> | undefined;
  if (metadata?.stage === "design-only") {
    const diag: ConfigDiagnostic = {
      path: "/metadata/stage",
      code: "DESIGN_ONLY_DRAFT",
      message: "QueryPack is marked stage=design-only",
    };
    if (mode === "runtime") errors.push(diag);
    else warnings.push(diag);
  }

  const dialectAssignment = (doc.dialectAssignment as Record<string, string> | undefined) ?? {};
  const requiredDialects = new Set(Object.values(dialectAssignment));
  const queries = (doc.queries as Record<string, Record<string, unknown>> | undefined) ?? {};

  for (const [queryId, query] of Object.entries(queries)) {
    if (!isValidOperationId(queryId)) {
      errors.push({
        path: `/queries/${queryId}`,
        code: "INVALID_OPERATION_ID",
        message: `Query ID "${queryId}" must match <resource>.<action> pattern`,
      });
    }

    const declaredParams = new Set(
      Object.keys((query.parameters as Record<string, unknown> | undefined) ?? {}),
    );
    const dialects = (query.dialects as Record<string, { sql?: string }> | undefined) ?? {};

    for (const reqDialect of requiredDialects) {
      if (!(reqDialect in dialects)) {
        errors.push({
          path: `/queries/${queryId}/dialects`,
          code: "MISSING_DIALECT_SQL",
          message: `Query "${queryId}" is missing SQL implementation for assigned dialect "${reqDialect}"`,
        });
      }
    }

    for (const [dialectName, def] of Object.entries(dialects)) {
      if (typeof def.sql !== "string") continue;
      const usedParams = extractNamedSqlParams(def.sql);
      for (const paramName of usedParams) {
        if (!declaredParams.has(paramName)) {
          errors.push({
            path: `/queries/${queryId}/dialects/${dialectName}/sql`,
            code: "UNDECLARED_SQL_PARAM",
            message: `SQL uses parameter ":${paramName}" which is not declared in parameters`,
          });
        }
      }
    }
  }
}

export function validateConfigDocument(
  doc: unknown,
  options: ValidateOptions = {},
): ValidationResult {
  const mode = options.mode ?? "runtime";
  const errors: ConfigDiagnostic[] = [];
  const warnings: ConfigDiagnostic[] = [];

  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      valid: false,
      errors: [{ path: "/", code: "INVALID_ROOT", message: "Config document must be a YAML/JSON object" }],
      warnings,
    };
  }

  const record = doc as Record<string, unknown>;
  const inferredKind =
    record.kind === undefined && typeof record.app === "string" && typeof record.stateFile === "string"
      ? "DeploymentConfig"
      : record.kind;
  const kind = inferredKind;
  if (
    kind !== "ApplicationDefinition" &&
    kind !== "DeploymentProfiles" &&
    kind !== "ConnectorDefinition" &&
    kind !== "QueryPack" &&
    kind !== "DeploymentConfig"
  ) {
    return {
      valid: false,
      errors: [
        {
          path: "/kind",
          code: "UNKNOWN_KIND",
          message: `Unsupported or missing kind "${String(kind)}"`,
        },
      ],
      warnings,
    };
  }

  const validator = getValidators()[kind];
  const schemaOk = validator(record);
  if (!schemaOk && validator.errors) {
    for (const err of validator.errors) {
      errors.push(formatAjvError(err));
    }
  }

  // Run semantic validation even after schema checks to surface actionable diagnostics
  switch (kind) {
    case "ApplicationDefinition":
      validateApplicationSemantics(record, mode, errors, warnings);
      break;
    case "DeploymentProfiles":
      validateProfilesSemantics(record, mode, errors, warnings);
      break;
    case "ConnectorDefinition":
      validateConnectorSemantics(record, mode, errors, warnings);
      break;
    case "QueryPack":
      validateQueryPackSemantics(record, mode, errors, warnings);
      break;
  }

  return {
    valid: errors.length === 0,
    kind,
    errors,
    warnings,
  };
}

export function validateYamlFile(filePath: string, options: ValidateOptions = {}): ValidationResult {
  const content = fs.readFileSync(filePath, "utf8");
  const parsed = parseYamlConfig(content);
  return validateConfigDocument(parsed, options);
}
