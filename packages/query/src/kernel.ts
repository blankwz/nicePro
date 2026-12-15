import {
  NiceProError,
  assertCapabilitiesSupported,
  redactValue,
  type CapabilityName,
  type ExecutionContext,
  type FileStorage,
  type HttpConnector,
  type Principal,
  type ProviderDescription,
  type SqlProvider,
  type Telemetry,
} from "@nicepro/core";
import {
  compileGetById,
  compileInsert,
  compilePatch,
  compileSelect,
} from "./compiler.js";
import {
  decodeCursor,
  decodeOutputValue,
  encodeCursor,
  type EntityDefinition,
  type FilterCondition,
  type SortSpec,
  type SqlDialectFamily,
} from "./types.js";

export type GenericTemplateKind =
  | "generic.list"
  | "generic.get"
  | "generic.create"
  | "generic.patch"
  | "generic.delete"
  | "generic.restore";

export interface OperationSpec {
  readonly id: string;
  readonly template?: GenericTemplateKind;
  readonly entity?: string;
  readonly handler?: string;
  readonly scopesAny?: readonly string[];
  readonly requires?: readonly CapabilityName[];
  readonly envelope?: string;
  readonly listEnvelope?: string;
}

export interface RouteSpec {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  readonly path: string;
  readonly operation: string;
  readonly public?: boolean;
}

export interface OperationRequest {
  readonly params?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly ifMatch?: string;
  readonly idempotencyKey?: string;
}

export interface OperationResponse {
  readonly status: number;
  readonly data: unknown;
  readonly etag?: string;
  readonly contentType?: string;
}

export type PluginHandler = (
  req: OperationRequest,
  ctx: ExecutionContext,
  services: PluginServices,
) => Promise<OperationResponse>;

export interface PluginServices {
  readonly sql: SqlProvider;
  readonly dialect: SqlDialectFamily;
  readonly fileStorage?: FileStorage;
  readonly getAuxiliaryConnector: (name: string) => HttpConnector;
  readonly getEntity: (name: string) => EntityDefinition;
}

export interface ApplicationKernelOptions {
  readonly appId: string;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly entities: Readonly<Record<string, EntityDefinition>>;
  readonly operations: Readonly<Record<string, OperationSpec>>;
  readonly routes: readonly RouteSpec[];
  readonly sqlProvider?: SqlProvider;
  readonly fileStorage?: FileStorage;
  readonly primaryConnector?: HttpConnector;
  readonly auxiliaryConnectors?: Readonly<Record<string, HttpConnector>>;
  readonly plugins?: Readonly<Record<string, PluginHandler>>;
  readonly telemetry?: Telemetry;
}

function generateUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function parseIfMatchRevision(ifMatch: string | undefined): number | undefined {
  if (!ifMatch) return undefined;
  const cleaned = ifMatch.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  if (!/^\d+$/.test(cleaned)) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "Invalid If-Match revision header; expected positive integer or quoted revision",
    });
  }
  return Number.parseInt(cleaned, 10);
}

function decodeRow(entity: EntityDefinition, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of Object.values(entity.fields)) {
    if (field.readable === false) continue;
    if (field.name in raw) {
      out[field.name] = decodeOutputValue(field.type, raw[field.name]);
    }
  }
  if (entity.revisionColumn && entity.revisionColumn in raw) {
    out[entity.revisionColumn] = Number(raw[entity.revisionColumn]);
  }
  return out;
}

export class ApplicationKernel {
  public readonly appId: string;
  public readonly profileId: string;
  public readonly profileRevision: string;
  public readonly routes: readonly RouteSpec[];

  private readonly entities: Readonly<Record<string, EntityDefinition>>;
  private readonly operations: Readonly<Record<string, OperationSpec>>;
  private readonly sqlProvider?: SqlProvider;
  private readonly fileStorage?: FileStorage;
  private readonly primaryConnector?: HttpConnector;
  private readonly auxiliaryConnectors: Readonly<Record<string, HttpConnector>>;
  private readonly plugins: Readonly<Record<string, PluginHandler>>;
  private readonly telemetry?: Telemetry;
  private cachedDescription: ProviderDescription | null = null;

  constructor(options: ApplicationKernelOptions) {
    this.appId = options.appId;
    this.profileId = options.profileId;
    this.profileRevision = options.profileRevision;
    this.entities = options.entities;
    this.operations = options.operations;
    this.routes = options.routes;
    if (options.sqlProvider !== undefined) this.sqlProvider = options.sqlProvider;
    if (options.fileStorage !== undefined) this.fileStorage = options.fileStorage;
    if (options.primaryConnector !== undefined) this.primaryConnector = options.primaryConnector;
    this.auxiliaryConnectors = options.auxiliaryConnectors ?? {};
    this.plugins = options.plugins ?? {};
    if (options.telemetry !== undefined) this.telemetry = options.telemetry;
  }

  public async describeBackend(): Promise<ProviderDescription | null> {
    if (!this.sqlProvider) return null;
    if (!this.cachedDescription) {
      this.cachedDescription = await this.sqlProvider.describe();
    }
    return this.cachedDescription;
  }

  private getDialect(desc: ProviderDescription): SqlDialectFamily {
    return desc.provider === "postgres" ? "postgres" : "sqlite-family";
  }

  private assertScopes(op: OperationSpec, principal: Principal): void {
    if (!op.scopesAny || op.scopesAny.length === 0) return;
    const allowed = op.scopesAny.some((s) => principal.scopes.includes(s));
    if (!allowed) {
      throw new NiceProError({
        code: "UNAUTHORIZED",
        message: `Principal "${principal.id}" lacks required scope for operation "${op.id}"`,
        details: { requiredAny: op.scopesAny },
      });
    }
  }

  public getAuxiliaryConnector(name: string): HttpConnector {
    const conn = this.auxiliaryConnectors[name];
    if (!conn) {
      throw new NiceProError({
        code: "NOT_FOUND",
        message: `Auxiliary connector "${name}" is not registered`,
      });
    }
    return conn;
  }

  public async executeOperation(
    operationId: string,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    const op = this.operations[operationId];
    if (!op) {
      throw new NiceProError({
        code: "NOT_FOUND",
        message: `Operation "${operationId}" is not registered`,
      });
    }

    this.assertScopes(op, ctx.principal);

    this.telemetry?.log({
      level: "info",
      message: `Executing operation ${operationId}`,
      requestId: ctx.requestId,
      operationId,
      appId: ctx.appId,
      profileRevision: ctx.profileRevision,
      fields: redactValue({ params: req.params }) as Record<string, unknown>,
    });

    if (this.primaryConnector && !this.sqlProvider) {
      if (op.requires && op.requires.length > 0) {
        const desc = await this.primaryConnector.describe();
        assertCapabilitiesSupported(op.requires, desc.capabilities, `connector:${desc.connectorId}`);
      }
      const res = await this.primaryConnector.invoke(
        {
          operationId,
          input: {
            ...(req.params ?? {}),
            ...(req.query ?? {}),
            ...(typeof req.body === "object" && req.body !== null ? (req.body as Record<string, unknown>) : {}),
            ...(req.ifMatch !== undefined ? { expectedVersion: req.ifMatch } : {}),
          },
          ...(req.idempotencyKey !== undefined ? { idempotencyKey: req.idempotencyKey } : {}),
        },
        ctx,
      );
      return { status: res.status, data: res.data };
    }

    if (!this.sqlProvider) {
      throw new NiceProError({
        code: "UNAVAILABLE",
        message: "No data source configured for kernel",
      });
    }

    const desc = await this.describeBackend();
    if (!desc) {
      throw new NiceProError({ code: "UNAVAILABLE", message: "SQL provider description unavailable" });
    }
    if (op.requires && op.requires.length > 0) {
      assertCapabilitiesSupported(op.requires, desc.capabilities, `provider:${desc.provider}`);
    }
    const dialect = this.getDialect(desc);

    if (op.handler) {
      const fn = this.plugins[op.handler];
      if (!fn) {
        throw new NiceProError({
          code: "UNSUPPORTED_CAPABILITY",
          message: `Plugin handler "${op.handler}" is not registered`,
        });
      }
      return fn(req, ctx, {
        sql: this.sqlProvider,
        dialect,
        ...(this.fileStorage ? { fileStorage: this.fileStorage } : {}),
        getAuxiliaryConnector: (name) => this.getAuxiliaryConnector(name),
        getEntity: (name) => {
          const ent = this.entities[name];
          if (!ent) {
            throw new NiceProError({ code: "NOT_FOUND", message: `Unknown entity "${name}"` });
          }
          return ent;
        },
      });
    }

    if (!op.template || !op.entity) {
      throw new NiceProError({
        code: "INTERNAL_ERROR",
        message: `Operation "${op.id}" has neither handler nor generic template + entity`,
      });
    }

    const entity = this.entities[op.entity];
    if (!entity) {
      throw new NiceProError({
        code: "INTERNAL_ERROR",
        message: `Entity "${op.entity}" not found`,
      });
    }

    switch (op.template) {
      case "generic.list":
        return this.handleList(op, entity, dialect, req, ctx);
      case "generic.get":
        return this.handleGet(op, entity, dialect, req, ctx);
      case "generic.create":
        return this.handleCreate(op, entity, dialect, req, ctx);
      case "generic.patch":
        return this.handlePatch(op, entity, dialect, req, ctx);
      case "generic.delete":
        return this.handleDelete(op, entity, dialect, req, ctx);
      case "generic.restore":
        return this.handleRestore(op, entity, dialect, req, ctx);
    }
  }

  private async handleList(
    op: OperationSpec,
    entity: EntityDefinition,
    dialect: SqlDialectFamily,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    const query = req.query ?? {};
    const rawLimit = query.limit ? Number.parseInt(query.limit, 10) : 20;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: "limit must be an integer between 1 and 100",
      });
    }

    const filters: FilterCondition[] = [];
    for (const [k, v] of Object.entries(query)) {
      if (k.startsWith("filter.")) {
        const parts = k.slice("filter.".length).split(".");
        const field = parts[0]!;
        const opName = (parts[1] ?? "eq") as FilterCondition["op"];
        filters.push({ field, op: opName, value: v });
      }
    }

    const sort: SortSpec[] = [];
    if (query.sort) {
      for (const token of query.sort.split(",")) {
        const trimmed = token.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("-")) {
          sort.push({ field: trimmed.slice(1), direction: "desc" });
        } else {
          sort.push({ field: trimmed, direction: "asc" });
        }
      }
    }

    const sortKey = JSON.stringify(sort);
    const filterKey = JSON.stringify(filters);
    let offset = 0;
    if (query.cursor) {
      const decoded = decodeCursor(query.cursor, {
        appId: ctx.appId,
        profileRevision: ctx.profileRevision,
        entity: entity.name,
        sortKey,
        filterKey,
      });
      offset = decoded.offset;
    }

    const stmt = compileSelect({
      entity,
      dialect,
      operationId: op.id,
      filters,
      sort,
      limit: rawLimit + 1,
      offset,
      includeDeleted: query.includeDeleted === "true",
    });

    const res = await this.sqlProvider!.execute<Record<string, unknown>>(stmt, ctx);
    const hasMore = res.rows.length > rawLimit;
    const pageRows = hasMore ? res.rows.slice(0, rawLimit) : res.rows;
    const items = pageRows.map((r) => decodeRow(entity, r));
    const nextCursor = hasMore
      ? encodeCursor({
          appId: ctx.appId,
          profileRevision: ctx.profileRevision,
          entity: entity.name,
          sortKey,
          filterKey,
          offset: offset + rawLimit,
        })
      : null;

    const key = op.listEnvelope ?? "items";
    return {
      status: 200,
      data: { [key]: items, nextCursor },
    };
  }

  private async handleGet(
    op: OperationSpec,
    entity: EntityDefinition,
    dialect: SqlDialectFamily,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    const id = req.params?.id;
    if (!id) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing path parameter id" });
    }
    const stmt = compileGetById({
      entity,
      dialect,
      operationId: op.id,
      id,
      includeDeleted: req.query?.includeDeleted === "true",
    });
    const res = await this.sqlProvider!.execute<Record<string, unknown>>(stmt, ctx);
    if (res.rows.length === 0) {
      throw new NiceProError({ code: "NOT_FOUND", message: `${entity.name} "${id}" not found` });
    }
    const decoded = decodeRow(entity, res.rows[0]!);
    const rev = entity.revisionColumn ? decoded[entity.revisionColumn] : undefined;
    const data = op.envelope ? { [op.envelope]: decoded } : decoded;
    return {
      status: 200,
      data,
      ...(rev !== undefined ? { etag: `"${String(rev)}"` } : {}),
    };
  }

  private async handleCreate(
    op: OperationSpec,
    entity: EntityDefinition,
    dialect: SqlDialectFamily,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "Request body must be a JSON object" });
    }
    const input = req.body as Record<string, unknown>;
    const record: Record<string, unknown> = {};
    const nowIso = new Date().toISOString();

    for (const key of Object.keys(input)) {
      const field = entity.fields[key];
      if (!field) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Unknown field "${key}" on entity "${entity.name}"`,
        });
      }
      if (field.writable === false) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${key}" is read-only and cannot be set by client`,
        });
      }
    }

    for (const field of Object.values(entity.fields)) {
      if (field.name in input) {
        const val = input[field.name];
        if (val === null && !field.nullable && field.name !== entity.softDeleteField) {
          throw new NiceProError({
            code: "VALIDATION_ERROR",
            message: `Field "${field.name}" cannot be null`,
          });
        }
        record[field.name] = val;
      } else if (field.generated === "uuid") {
        record[field.name] = generateUuid();
      } else if (field.generated === "now") {
        record[field.name] = nowIso;
      } else if (field.defaultValue !== undefined) {
        record[field.name] = structuredClone(field.defaultValue);
      } else if (field.required) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Missing required field "${field.name}"`,
        });
      }
    }

    const insertStmt = compileInsert({ entity, dialect, operationId: op.id, record });
    await this.sqlProvider!.execute(insertStmt, ctx);

    const id = String(record[entity.primaryKey]);
    const getStmt = compileGetById({ entity, dialect, operationId: `${op.id}.readback`, id, includeDeleted: true });
    const readback = await this.sqlProvider!.execute<Record<string, unknown>>(getStmt, ctx);
    const decoded = decodeRow(entity, readback.rows[0]!);
    const rev = entity.revisionColumn ? decoded[entity.revisionColumn] : undefined;
    const data = op.envelope ? { [op.envelope]: decoded } : decoded;

    return {
      status: 201,
      data,
      ...(rev !== undefined ? { etag: `"${String(rev)}"` } : {}),
    };
  }

  private async handlePatch(
    op: OperationSpec,
    entity: EntityDefinition,
    dialect: SqlDialectFamily,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    const id = req.params?.id;
    if (!id) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing path parameter id" });
    }
    if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "PATCH body must be a JSON object" });
    }
    const input = req.body as Record<string, unknown>;
    const patch: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(input)) {
      const field = entity.fields[key];
      if (!field) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Unknown field "${key}" on entity "${entity.name}"`,
        });
      }
      if (field.writable === false) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${key}" is read-only and cannot be modified`,
        });
      }
      if (val === null && !field.nullable && field.name !== entity.softDeleteField) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Field "${key}" is not nullable`,
        });
      }
      // Explicitly preserve missing vs "" vs null: only present keys are added to patch
      patch[key] = val;
    }

    if ("updated_at" in entity.fields && entity.fields.updated_at?.generated === "now") {
      patch.updated_at = new Date().toISOString();
    }

    const expectedRevision = parseIfMatchRevision(req.ifMatch);
    const patchStmt = compilePatch({
      entity,
      dialect,
      operationId: op.id,
      id,
      patch,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    });

    const result = await this.sqlProvider!.execute(patchStmt, ctx);
    if (result.affectedRows === 0) {
      const exists = await this.sqlProvider!.execute<Record<string, unknown>>(
        compileGetById({ entity, dialect, operationId: `${op.id}.check`, id }),
        ctx,
      );
      if (exists.rows.length === 0) {
        throw new NiceProError({ code: "NOT_FOUND", message: `${entity.name} "${id}" not found` });
      }
      throw new NiceProError({
        code: "CONFLICT",
        message: `Revision conflict updating ${entity.name} "${id}"`,
        details: { expectedRevision, current: decodeRow(entity, exists.rows[0]!) },
      });
    }

    const readback = await this.sqlProvider!.execute<Record<string, unknown>>(
      compileGetById({ entity, dialect, operationId: `${op.id}.readback`, id }),
      ctx,
    );
    const decoded = decodeRow(entity, readback.rows[0]!);
    const rev = entity.revisionColumn ? decoded[entity.revisionColumn] : undefined;
    const data = op.envelope ? { [op.envelope]: decoded } : decoded;
    return {
      status: 200,
      data,
      ...(rev !== undefined ? { etag: `"${String(rev)}"` } : {}),
    };
  }

  private async handleDelete(
    op: OperationSpec,
    entity: EntityDefinition,
    dialect: SqlDialectFamily,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    const id = req.params?.id;
    if (!id) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing path parameter id" });
    }
    if (!entity.softDeleteField) {
      throw new NiceProError({
        code: "UNSUPPORTED_CAPABILITY",
        message: `Entity "${entity.name}" does not support soft delete`,
      });
    }
    const patchStmt = compilePatch({
      entity,
      dialect,
      operationId: op.id,
      id,
      patch: { [entity.softDeleteField]: new Date().toISOString() },
    });
    const res = await this.sqlProvider!.execute(patchStmt, ctx);
    if (res.affectedRows === 0) {
      throw new NiceProError({ code: "NOT_FOUND", message: `${entity.name} "${id}" not found` });
    }
    return { status: 200, data: { deleted: true, id } };
  }

  private async handleRestore(
    op: OperationSpec,
    entity: EntityDefinition,
    dialect: SqlDialectFamily,
    req: OperationRequest,
    ctx: ExecutionContext,
  ): Promise<OperationResponse> {
    const id = req.params?.id;
    if (!id) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing path parameter id" });
    }
    if (!entity.softDeleteField) {
      throw new NiceProError({
        code: "UNSUPPORTED_CAPABILITY",
        message: `Entity "${entity.name}" does not support restore`,
      });
    }
    const patchStmt = compilePatch({
      entity,
      dialect,
      operationId: op.id,
      id,
      patch: { [entity.softDeleteField]: null },
      includeDeleted: true,
    });
    const res = await this.sqlProvider!.execute(patchStmt, ctx);
    if (res.affectedRows === 0) {
      throw new NiceProError({ code: "NOT_FOUND", message: `${entity.name} "${id}" not found` });
    }
    const readback = await this.sqlProvider!.execute<Record<string, unknown>>(
      compileGetById({ entity, dialect, operationId: `${op.id}.readback`, id }),
      ctx,
    );
    return { status: 200, data: { restored: true, item: decodeRow(entity, readback.rows[0]!) } };
  }
}
