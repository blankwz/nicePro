import { NiceProError, type BoundStatement } from "@nicepro/core";
import {
  ParameterCollector,
  escapeLikePattern,
  normalizeInputValue,
  quoteIdent,
  type EntityDefinition,
  type FieldDefinition,
  type FilterCondition,
  type SortSpec,
  type SqlDialectFamily,
} from "./types.js";

function getColumn(field: FieldDefinition): string {
  return quoteIdent(field.column ?? field.name);
}

function resolveField(entity: EntityDefinition, name: string): FieldDefinition {
  const field = entity.fields[name];
  if (!field) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Unknown field "${name}" on entity "${entity.name}"`,
    });
  }
  return field;
}

export function compileSelect(options: {
  readonly entity: EntityDefinition;
  readonly dialect: SqlDialectFamily;
  readonly operationId: string;
  readonly filters?: readonly FilterCondition[];
  readonly sort?: readonly SortSpec[];
  readonly limit: number;
  readonly offset: number;
  readonly includeDeleted?: boolean;
}): BoundStatement {
  const { entity, dialect, operationId, limit, offset } = options;
  const collector = new ParameterCollector(dialect);
  const table = quoteIdent(entity.table);

  const readableFields = Object.values(entity.fields).filter((f) => f.readable !== false);
  const columns = readableFields.map((f) => `${getColumn(f)} AS ${quoteIdent(f.name)}`);
  if (entity.revisionColumn && !entity.fields[entity.revisionColumn]) {
    columns.push(quoteIdent(entity.revisionColumn));
  }

  const whereClauses: string[] = [];
  if (entity.softDeleteField && !options.includeDeleted) {
    const softField = resolveField(entity, entity.softDeleteField);
    whereClauses.push(`${getColumn(softField)} IS NULL`);
  }

  for (const filter of options.filters ?? []) {
    const field = resolveField(entity, filter.field);
    if (field.filterable === false) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Field "${filter.field}" is not filterable`,
      });
    }
    const col = getColumn(field);
    switch (filter.op) {
      case "isNull":
        whereClauses.push(filter.value === false ? `${col} IS NOT NULL` : `${col} IS NULL`);
        break;
      case "eq":
        whereClauses.push(`${col} = ${collector.add(field.type, normalizeInputValue(field.type, filter.value, field.name))}`);
        break;
      case "ne":
        whereClauses.push(`${col} <> ${collector.add(field.type, normalizeInputValue(field.type, filter.value, field.name))}`);
        break;
      case "gt":
        whereClauses.push(`${col} > ${collector.add(field.type, normalizeInputValue(field.type, filter.value, field.name))}`);
        break;
      case "gte":
        whereClauses.push(`${col} >= ${collector.add(field.type, normalizeInputValue(field.type, filter.value, field.name))}`);
        break;
      case "lt":
        whereClauses.push(`${col} < ${collector.add(field.type, normalizeInputValue(field.type, filter.value, field.name))}`);
        break;
      case "lte":
        whereClauses.push(`${col} <= ${collector.add(field.type, normalizeInputValue(field.type, filter.value, field.name))}`);
        break;
      case "in": {
        if (!Array.isArray(filter.value) || filter.value.length === 0) {
          whereClauses.push("1 = 0");
        } else {
          const placeholders = filter.value.map((v) =>
            collector.add(field.type, normalizeInputValue(field.type, v, field.name)),
          );
          whereClauses.push(`${col} IN (${placeholders.join(", ")})`);
        }
        break;
      }
      case "contains": {
        if (typeof filter.value !== "string") {
          throw new NiceProError({ code: "VALIDATION_ERROR", message: `contains requires string value` });
        }
        const ph = collector.add("text", `%${escapeLikePattern(filter.value)}%`);
        whereClauses.push(`${col} LIKE ${ph} ESCAPE '\\'`);
        break;
      }
      case "prefix": {
        if (typeof filter.value !== "string") {
          throw new NiceProError({ code: "VALIDATION_ERROR", message: `prefix requires string value` });
        }
        const ph = collector.add("text", `${escapeLikePattern(filter.value)}%`);
        whereClauses.push(`${col} LIKE ${ph} ESCAPE '\\'`);
        break;
      }
    }
  }

  const orderParts: string[] = [];
  let hasPkTieBreaker = false;
  for (const s of options.sort ?? []) {
    const field = resolveField(entity, s.field);
    if (field.sortable === false) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Field "${s.field}" is not sortable`,
      });
    }
    const dir = s.direction === "desc" ? "DESC" : "ASC";
    orderParts.push(`${getColumn(field)} ${dir}`);
    if (s.field === entity.primaryKey) hasPkTieBreaker = true;
  }
  if (!hasPkTieBreaker) {
    const pkField = resolveField(entity, entity.primaryKey);
    orderParts.push(`${getColumn(pkField)} ASC`);
  }

  const limitPh = collector.add("int32", limit);
  const offsetPh = collector.add("int32", offset);

  const sql = [
    `SELECT ${columns.join(", ")} FROM ${table}`,
    whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "",
    `ORDER BY ${orderParts.join(", ")}`,
    `LIMIT ${limitPh} OFFSET ${offsetPh}`,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    sql,
    params: collector.all(),
    operationId,
    readOnly: true,
  };
}

export function compileGetById(options: {
  readonly entity: EntityDefinition;
  readonly dialect: SqlDialectFamily;
  readonly operationId: string;
  readonly id: string;
  readonly includeDeleted?: boolean;
}): BoundStatement {
  const { entity, dialect, operationId, id } = options;
  const collector = new ParameterCollector(dialect);
  const table = quoteIdent(entity.table);
  const pkField = resolveField(entity, entity.primaryKey);

  const readableFields = Object.values(entity.fields).filter((f) => f.readable !== false);
  const columns = readableFields.map((f) => `${getColumn(f)} AS ${quoteIdent(f.name)}`);
  if (entity.revisionColumn && !entity.fields[entity.revisionColumn]) {
    columns.push(quoteIdent(entity.revisionColumn));
  }

  const whereParts = [`${getColumn(pkField)} = ${collector.add(pkField.type, id)}`];
  if (entity.softDeleteField && !options.includeDeleted) {
    const softField = resolveField(entity, entity.softDeleteField);
    whereParts.push(`${getColumn(softField)} IS NULL`);
  }

  return {
    sql: `SELECT ${columns.join(", ")} FROM ${table} WHERE ${whereParts.join(" AND ")}`,
    params: collector.all(),
    operationId,
    readOnly: true,
    expectedRowCount: "zero_or_one",
  };
}

export function compileInsert(options: {
  readonly entity: EntityDefinition;
  readonly dialect: SqlDialectFamily;
  readonly operationId: string;
  readonly record: Readonly<Record<string, unknown>>;
}): BoundStatement {
  const { entity, dialect, operationId, record } = options;
  const collector = new ParameterCollector(dialect);
  const table = quoteIdent(entity.table);

  const cols: string[] = [];
  const placeholders: string[] = [];

  for (const field of Object.values(entity.fields)) {
    if (!(field.name in record)) continue;
    const raw = record[field.name];
    const normalized = normalizeInputValue(field.type, raw, field.name);
    cols.push(getColumn(field));
    const ph = collector.add(field.type, normalized, field.name);
    placeholders.push(dialect === "postgres" && field.type === "json" ? `CAST(${ph} AS jsonb)` : ph);
  }

  if (entity.revisionColumn && !(entity.revisionColumn in entity.fields)) {
    cols.push(quoteIdent(entity.revisionColumn));
    placeholders.push(collector.add("int32", 1, entity.revisionColumn));
  }

  return {
    sql: `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`,
    params: collector.all(),
    operationId,
    readOnly: false,
    expectedRowCount: "one",
  };
}

export function compilePatch(options: {
  readonly entity: EntityDefinition;
  readonly dialect: SqlDialectFamily;
  readonly operationId: string;
  readonly id: string;
  readonly patch: Readonly<Record<string, unknown>>;
  readonly expectedRevision?: number;
  readonly includeDeleted?: boolean;
}): BoundStatement {
  const { entity, dialect, operationId, id, patch, expectedRevision } = options;
  const collector = new ParameterCollector(dialect);
  const table = quoteIdent(entity.table);
  const pkField = resolveField(entity, entity.primaryKey);

  const setParts: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const field = resolveField(entity, key);
    const normalized = normalizeInputValue(field.type, value, field.name);
    const ph = collector.add(field.type, normalized, field.name);
    setParts.push(
      dialect === "postgres" && field.type === "json"
        ? `${getColumn(field)} = CAST(${ph} AS jsonb)`
        : `${getColumn(field)} = ${ph}`,
    );
  }

  if (entity.revisionColumn) {
    const revCol = quoteIdent(entity.revisionColumn);
    setParts.push(`${revCol} = ${revCol} + 1`);
  }

  if (setParts.length === 0) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "PATCH payload has no updatable fields",
    });
  }

  const whereParts = [`${getColumn(pkField)} = ${collector.add(pkField.type, id)}`];
  if (entity.softDeleteField && !options.includeDeleted) {
    const softField = resolveField(entity, entity.softDeleteField);
    whereParts.push(`${getColumn(softField)} IS NULL`);
  }
  if (expectedRevision !== undefined) {
    if (!entity.revisionColumn) {
      throw new NiceProError({
        code: "UNSUPPORTED_CAPABILITY",
        message: `Entity "${entity.name}" does not declare a revisionColumn for CAS`,
      });
    }
    whereParts.push(`${quoteIdent(entity.revisionColumn)} = ${collector.add("int32", expectedRevision)}`);
  }

  return {
    sql: `UPDATE ${table} SET ${setParts.join(", ")} WHERE ${whereParts.join(" AND ")}`,
    params: collector.all(),
    operationId,
    readOnly: false,
    expectedRowCount: "one",
  };
}
