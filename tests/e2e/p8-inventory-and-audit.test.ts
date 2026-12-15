import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import type { ExecutionContext, SqlProvider } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import { LibSqlProvider } from "@nicepro/provider-libsql";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import type { SqlDialectFamily } from "@nicepro/query";
import { createInventoryKernel, initializeInventorySchema } from "@nicepro/app-inventory";

function makeCtx(idempotencyKey?: string): ExecutionContext {
  return {
    appId: "inventory-demo",
    profileId: "inv-p8",
    profileRevision: "rev-1",
    requestId: idempotencyKey ?? "req-p8",
    principal: { id: "ops", scopes: ["inventory.read", "inventory.write"] },
    signal: new AbortController().signal,
  };
}

describe("P8: Full Inventory multi-entity app across all 4 engines reusing zero-business core", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p8-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runInventoryE2E(
    providerName: string,
    provider: SqlProvider,
    dialect: SqlDialectFamily,
  ) {
    for (const t of ["stock_adjustments", "stock", "warehouses", "products"]) {
      await provider.execute(
        { sql: `DROP TABLE IF EXISTS ${t}`, params: [], operationId: "clean", readOnly: false },
        makeCtx(),
      );
    }
    await initializeInventorySchema(provider, dialect);
    const kernel = createInventoryKernel({
      sqlProvider: provider,
      profileId: `inv-${providerName}`,
      profileRevision: "rev-1",
    });

    const prod = await kernel.executeOperation(
      "product.create",
      { body: { sku: `SKU-${providerName}`, name: "NAS Drive 8TB", unit_price: "1299.00" } },
      makeCtx(),
    );
    const productId = String((prod.data as { product: { id: string } }).product.id);

    const wh = await kernel.executeOperation(
      "warehouse.create",
      { body: { code: `WH-${providerName}`, name: "Shanghai Main" } },
      makeCtx(),
    );
    const warehouseId = String((wh.data as { warehouse: { id: string } }).warehouse.id);

    const st = await kernel.executeOperation(
      "stock.create",
      { body: { product_id: productId, warehouse_id: warehouseId, quantity: 10 } },
      makeCtx(),
    );
    const stockId = String((st.data as { stock: { id: string } }).stock.id);

    // Valid deduction: 10 -> 7
    const adj1 = await kernel.executeOperation(
      "stock.adjust",
      { params: { id: stockId }, body: { delta: -3, reason: "order-1", expectedRevision: 1 }, idempotencyKey: `idk-${providerName}-1` },
      makeCtx(),
    );
    expect((adj1.data as { stock: { quantity: number; np_revision: number } }).stock.quantity).toBe(7);
    expect((adj1.data as { stock: { np_revision: number } }).stock.np_revision).toBe(2);

    // Duplicate idempotencyKey triggers CONSTRAINT rollback (quantity must stay 7!)
    await expect(
      kernel.executeOperation(
        "stock.adjust",
        { params: { id: stockId }, body: { delta: -1, reason: "dup-idem", expectedRevision: 2 }, idempotencyKey: `idk-${providerName}-1` },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "CONSTRAINT" });

    // Over-deduction (-10 when only 7 available) rejected with CONFLICT
    await expect(
      kernel.executeOperation(
        "stock.adjust",
        { params: { id: stockId }, body: { delta: -10, reason: "over-deduct", expectedRevision: 2 } },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Stale revision rejected with CONFLICT
    await expect(
      kernel.executeOperation(
        "stock.adjust",
        { params: { id: stockId }, body: { delta: -1, reason: "stale", expectedRevision: 1 } },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Quantity remains intact at 7
    const after = await kernel.executeOperation("stock.get", { params: { id: stockId } }, makeCtx());
    expect((after.data as { stock: { quantity: number } }).stock.quantity).toBe(7);
  }

  it("runs complete multi-entity Inventory workflow on SQLite real file", async () => {
    const provider = new SqliteProvider({ filePath: path.join(tmpDir, "inv.sqlite") });
    try {
      await runInventoryE2E("sqlite", provider, "sqlite-family");
    } finally {
      await provider.close();
    }
  });

  it("runs identical multi-entity Inventory workflow on REAL Miniflare D1", async () => {
    const mf = new Miniflare({
      modules: true,
      script: `export default { fetch() { return new Response("ok"); } };`,
      d1Databases: { NICEPRO_DB: "inv-p8-d1" },
      d1Persist: path.join(tmpDir, "mf-inv"),
    });
    const db = (await mf.getD1Database("NICEPRO_DB")) as unknown as D1DatabaseLike;
    const provider = new D1BindingProvider({ db });
    try {
      await runInventoryE2E("d1-miniflare", provider, "sqlite-family");
    } finally {
      await provider.close();
      await mf.dispose();
    }
  });

  // Real-backend case: reported as skipped (NOT_RUN) when env var is unset, never silently dropped.
  {
    it.skipIf(!process.env.NICEPRO_PG_DSN)("runs identical multi-entity Inventory workflow on REAL Docker PostgreSQL", async () => {
      const provider = new PostgresProvider({ connectionString: process.env.NICEPRO_PG_DSN! });
      try {
        await runInventoryE2E("postgres", provider, "postgres");
      } finally {
        await provider.close();
      }
    });
  }

  // Real-backend case: reported as skipped (NOT_RUN) when env var is unset, never silently dropped.
  {
    it.skipIf(!process.env.NICEPRO_LIBSQL_URL)("runs identical multi-entity Inventory workflow on REAL Docker remote sqld (libSQL)", async () => {
      const provider = new LibSqlProvider({ url: process.env.NICEPRO_LIBSQL_URL! });
      try {
        await runInventoryE2E("libsql", provider, "sqlite-family");
      } finally {
        await provider.close();
      }
    });
  }
});
