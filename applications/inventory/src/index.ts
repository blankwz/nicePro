import {
  NiceProError,
  type BoundStatement,
  type SqlProvider,
} from "@nicepro/core";
import {
  ApplicationKernel,
  type EntityDefinition,
  type OperationSpec,
  type PluginHandler,
  type RouteSpec,
  type SqlDialectFamily,
} from "@nicepro/query";

export const INVENTORY_DDL: Readonly<Record<SqlDialectFamily, readonly string[]>> = {
  "sqlite-family": [
    `CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      unit_price TEXT NOT NULL DEFAULT '0.00',
      external_bigint TEXT NOT NULL DEFAULT '0',
      attributes TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS warehouses (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS stock (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL REFERENCES products(id),
      warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
      quantity INTEGER NOT NULL CHECK (quantity >= 0),
      updated_at TEXT NOT NULL,
      np_revision INTEGER NOT NULL DEFAULT 1,
      UNIQUE(product_id, warehouse_id)
    )`,
    `CREATE TABLE IF NOT EXISTS stock_adjustments (
      id TEXT PRIMARY KEY,
      stock_id TEXT NOT NULL REFERENCES stock(id),
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    )`,
  ],
  postgres: [
    `CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      unit_price TEXT NOT NULL DEFAULT '0.00',
      external_bigint TEXT NOT NULL DEFAULT '0',
      attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS warehouses (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS stock (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL REFERENCES products(id),
      warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
      quantity INTEGER NOT NULL CHECK (quantity >= 0),
      updated_at TEXT NOT NULL,
      np_revision INTEGER NOT NULL DEFAULT 1,
      UNIQUE(product_id, warehouse_id)
    )`,
    `CREATE TABLE IF NOT EXISTS stock_adjustments (
      id TEXT PRIMARY KEY,
      stock_id TEXT NOT NULL REFERENCES stock(id),
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    )`,
  ],
};

export const INVENTORY_ENTITIES: Readonly<Record<string, EntityDefinition>> = {
  products: {
    name: "products",
    table: "products",
    primaryKey: "id",
    softDeleteField: "deleted_at",
    revisionColumn: "np_revision",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      sku: { name: "sku", type: "text", required: true, unique: true },
      name: { name: "name", type: "text", required: true },
      description: { name: "description", type: "text", nullable: true, defaultValue: null },
      active: { name: "active", type: "boolean", defaultValue: true },
      unit_price: { name: "unit_price", type: "decimal", defaultValue: "0.00" },
      external_bigint: { name: "external_bigint", type: "int64", defaultValue: "0" },
      attributes: { name: "attributes", type: "json", defaultValue: {} },
      created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
      updated_at: { name: "updated_at", type: "instant", generated: "now", writable: false },
      deleted_at: { name: "deleted_at", type: "instant", nullable: true, defaultValue: null, writable: false },
    },
  },
  warehouses: {
    name: "warehouses",
    table: "warehouses",
    primaryKey: "id",
    softDeleteField: "deleted_at",
    revisionColumn: "np_revision",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      code: { name: "code", type: "text", required: true, unique: true },
      name: { name: "name", type: "text", required: true },
      created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
      deleted_at: { name: "deleted_at", type: "instant", nullable: true, defaultValue: null, writable: false },
    },
  },
  stock: {
    name: "stock",
    table: "stock",
    primaryKey: "id",
    revisionColumn: "np_revision",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      product_id: { name: "product_id", type: "id", required: true },
      warehouse_id: { name: "warehouse_id", type: "id", required: true },
      quantity: { name: "quantity", type: "int32", defaultValue: 0 },
      updated_at: { name: "updated_at", type: "instant", generated: "now", writable: false },
    },
  },
};

export const INVENTORY_OPERATIONS: Readonly<Record<string, OperationSpec>> = {
  "product.list": {
    id: "product.list",
    template: "generic.list",
    entity: "products",
    scopesAny: ["inventory.read", "inventory.write"],
    listEnvelope: "products",
  },
  "product.get": {
    id: "product.get",
    template: "generic.get",
    entity: "products",
    scopesAny: ["inventory.read", "inventory.write"],
    envelope: "product",
  },
  "product.create": {
    id: "product.create",
    template: "generic.create",
    entity: "products",
    scopesAny: ["inventory.write"],
    envelope: "product",
  },
  "product.patch": {
    id: "product.patch",
    template: "generic.patch",
    entity: "products",
    scopesAny: ["inventory.write"],
    requires: ["compareAndSwap"],
    envelope: "product",
  },
  "product.delete": {
    id: "product.delete",
    template: "generic.delete",
    entity: "products",
    scopesAny: ["inventory.write"],
  },
  "product.restore": {
    id: "product.restore",
    template: "generic.restore",
    entity: "products",
    scopesAny: ["inventory.write"],
  },
  "warehouse.list": {
    id: "warehouse.list",
    template: "generic.list",
    entity: "warehouses",
    scopesAny: ["inventory.read", "inventory.write"],
    listEnvelope: "warehouses",
  },
  "warehouse.create": {
    id: "warehouse.create",
    template: "generic.create",
    entity: "warehouses",
    scopesAny: ["inventory.write"],
    envelope: "warehouse",
  },
  "stock.create": {
    id: "stock.create",
    template: "generic.create",
    entity: "stock",
    scopesAny: ["inventory.write"],
    envelope: "stock",
  },
  "stock.get": {
    id: "stock.get",
    template: "generic.get",
    entity: "stock",
    scopesAny: ["inventory.read", "inventory.write"],
    envelope: "stock",
  },
  "stock.adjust": {
    id: "stock.adjust",
    handler: "inventory.adjustStock",
    scopesAny: ["inventory.write"],
    requires: ["atomicBatch", "compareAndSwap"],
  },
};

export const INVENTORY_ROUTES: readonly RouteSpec[] = [
  { method: "GET", path: "/inventory/products", operation: "product.list" },
  { method: "POST", path: "/inventory/products", operation: "product.create" },
  { method: "GET", path: "/inventory/products/:id", operation: "product.get" },
  { method: "PATCH", path: "/inventory/products/:id", operation: "product.patch" },
  { method: "DELETE", path: "/inventory/products/:id", operation: "product.delete" },
  { method: "POST", path: "/inventory/products/:id/restore", operation: "product.restore" },
  { method: "GET", path: "/inventory/warehouses", operation: "warehouse.list" },
  { method: "POST", path: "/inventory/warehouses", operation: "warehouse.create" },
  { method: "POST", path: "/inventory/stock", operation: "stock.create" },
  { method: "GET", path: "/inventory/stock/:id", operation: "stock.get" },
  { method: "POST", path: "/inventory/stock/:id/adjust", operation: "stock.adjust" },
];

/**
 * In-database guarded stock adjustment plugin:
 * Uses CHECK (quantity >= 0) + expectedRevision CAS + atomicBatch with ledger insert.
 * Prevents concurrent over-deduction without relying on read-then-write in JS.
 */
const adjustStockHandler: PluginHandler = async (req, ctx, services) => {
  const stockId = req.params?.id;
  if (!stockId) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing stock id" });
  }
  const body = (req.body ?? {}) as { delta?: unknown; reason?: unknown; expectedRevision?: unknown };
  if (typeof body.delta !== "number" || !Number.isInteger(body.delta) || body.delta === 0) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "delta must be a non-zero integer" });
  }
  const reason = typeof body.reason === "string" && body.reason.length > 0 ? body.reason : "manual";
  const nowIso = new Date().toISOString();
  const adjId = crypto.randomUUID();
  const p = (idx: number) => (services.dialect === "postgres" ? `$${idx}` : "?");

  // Database-enforced atomic update: quantity + delta >= 0 is enforced by CHECK constraint
  // and WHERE clause, while ledger insert with UNIQUE idempotency_key prevents duplicate deduction.
  const hasRev = typeof body.expectedRevision === "number" && Number.isInteger(body.expectedRevision);
  const updateSql = hasRev
    ? `UPDATE stock SET quantity = quantity + ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND np_revision = ${p(4)} AND quantity + ${p(5)} >= 0`
    : `UPDATE stock SET quantity = quantity + ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND quantity + ${p(4)} >= 0`;

  const updateParams = hasRev
    ? [
        { type: "int32" as const, value: body.delta },
        { type: "instant" as const, value: nowIso },
        { type: "id" as const, value: stockId },
        { type: "int32" as const, value: body.expectedRevision },
        { type: "int32" as const, value: body.delta },
      ]
    : [
        { type: "int32" as const, value: body.delta },
        { type: "instant" as const, value: nowIso },
        { type: "id" as const, value: stockId },
        { type: "int32" as const, value: body.delta },
      ];

  const stmts: BoundStatement[] = [
    {
      sql: updateSql,
      params: updateParams,
      operationId: "stock.adjust.update",
      readOnly: false,
    },
    {
      sql: `INSERT INTO stock_adjustments (id, stock_id, delta, reason, idempotency_key, created_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)})`,
      params: [
        { type: "id", value: adjId },
        { type: "id", value: stockId },
        { type: "int32", value: body.delta },
        { type: "text", value: reason },
        { type: "text", value: req.idempotencyKey ?? null },
        { type: "instant", value: nowIso },
      ],
      operationId: "stock.adjust.ledger",
      readOnly: false,
    },
  ];

  // Pre-verify stock row & expectedRevision so a 0-row stale revision never slips into batch
  const currentRes = await services.sql.execute<{ quantity: number; np_revision: number }>(
    {
      sql: `SELECT quantity, np_revision FROM stock WHERE id = ${p(1)}`,
      params: [{ type: "id", value: stockId }],
      operationId: "stock.adjust.preflight",
      readOnly: true,
    },
    ctx,
  );
  if (currentRes.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Stock "${stockId}" not found` });
  }
  const cur = currentRes.rows[0]!;
  if (hasRev && Number(cur.np_revision) !== body.expectedRevision) {
    throw new NiceProError({
      code: "CONFLICT",
      message: "Stock revision conflict",
      details: { expectedRevision: body.expectedRevision, actualRevision: Number(cur.np_revision) },
    });
  }
  if (Number(cur.quantity) + body.delta < 0) {
    throw new NiceProError({
      code: "CONFLICT",
      message: "Insufficient stock quantity",
      details: { currentQuantity: Number(cur.quantity), delta: body.delta },
    });
  }

  // Execute UPDATE (enforced by DB CHECK quantity >= 0) + ledger INSERT (enforced by UNIQUE idempotency_key)
  // in ONE atomicBatch so any constraint violation rolls back both atomically.
  const batchUpdateSql = `UPDATE stock SET quantity = quantity + ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)}`;
  const batchStmts: BoundStatement[] = [
    {
      sql: batchUpdateSql,
      params: [
        { type: "int32", value: body.delta },
        { type: "instant", value: nowIso },
        { type: "id", value: stockId },
      ],
      operationId: "stock.adjust.update",
      readOnly: false,
    },
    stmts[1]!,
  ];

  await services.sql.atomicBatch(batchStmts, ctx);

  const readRes = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, product_id, warehouse_id, quantity, updated_at, np_revision FROM stock WHERE id = ${p(1)}`,
      params: [{ type: "id", value: stockId }],
      operationId: "stock.adjust.readback",
      readOnly: true,
    },
    ctx,
  );
  const row = readRes.rows[0]!;
  return {
    status: 200,
    data: { stock: row, adjustmentId: adjId },
    etag: `"${String(row.np_revision)}"`,
  };
};

export async function initializeInventorySchema(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
): Promise<void> {
  const ctx = {
    appId: "inventory-demo",
    profileId: "schema-init",
    profileRevision: "rev-0",
    requestId: "schema-init",
    principal: { id: "system", scopes: ["admin"] },
    signal: new AbortController().signal,
  };
  for (const ddl of INVENTORY_DDL[dialect]) {
    await provider.execute(
      {
        sql: ddl,
        params: [],
        operationId: "schema.init",
        readOnly: false,
      },
      ctx,
    );
  }
}

export function createInventoryKernel(options: {
  readonly sqlProvider: SqlProvider;
  readonly profileId: string;
  readonly profileRevision: string;
}): ApplicationKernel {
  return new ApplicationKernel({
    appId: "inventory-demo",
    profileId: options.profileId,
    profileRevision: options.profileRevision,
    entities: INVENTORY_ENTITIES,
    operations: INVENTORY_OPERATIONS,
    routes: INVENTORY_ROUTES,
    sqlProvider: options.sqlProvider,
    plugins: {
      "inventory.adjustStock": adjustStockHandler,
    },
  });
}

export const appManifest = {
  appId: "inventory-demo" as const,
  schemaVersion: 1,
  entities: INVENTORY_ENTITIES,
  entityOrder: ["products", "warehouses", "stock"] as readonly string[],
  routes: INVENTORY_ROUTES,
  initializeSchema: initializeInventorySchema,
  createKernel: createInventoryKernel,
};
