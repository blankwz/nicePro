import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVerifier } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { createKernelHttpApp, startNodeHttpServer } from "@nicepro/runtime-node";
import { runSqlProviderContractSuite } from "@nicepro/testing";
import { createInventoryKernel, initializeInventorySchema } from "@nicepro/app-inventory";

// 1. Run shared SQL Provider Contract Suite against a real isolated SQLite file
runSqlProviderContractSuite("SQLite (better-sqlite3 real file)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p1-contract-"));
  const filePath = path.join(dir, "contract.sqlite");
  const provider = new SqliteProvider({ filePath, backendId: "sqlite-local-isolated" });
  return {
    provider,
    dialect: "sqlite-family",
    cleanup: async () => {
      await provider.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
});

// 2. P1 Vertical Slice: Inventory MVP over real Node HTTP server + SQLite file restart persistence
describe("P1 Vertical Slice: Inventory products HTTP + SQLite persistence across restart", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p1-http-"));
  const dbPath = path.join(tempDir, "inventory.sqlite");

  const authVerifier: AuthVerifier = {
    async verify(req) {
      const auth = req.headers.get("authorization");
      if (auth === "Bearer write-token") {
        return { id: "user-admin", scopes: ["inventory.read", "inventory.write"] };
      }
      if (auth === "Bearer read-token") {
        return { id: "user-reader", scopes: ["inventory.read"] };
      }
      return null;
    },
  };

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("supports HTTP create, read, PATCH (CAS + missing/null), soft-delete, restore, and survives full server restart", async () => {
    // --- Boot #1 ---
    const provider1 = new SqliteProvider({ filePath: dbPath, backendId: "sqlite-local-isolated", datasetId: "inv-p1" });
    await initializeInventorySchema(provider1, "sqlite-family");
    const kernel1 = createInventoryKernel({
      sqlProvider: provider1,
      profileId: "inventory-sqlite",
      profileRevision: "rev-1",
    });
    const server1 = await startNodeHttpServer(createKernelHttpApp({ kernel: kernel1, authVerifier }), 0);

    let createdId = "";
    try {
      // Unauthenticated health works without secrets
      const healthRes = await fetch(`${server1.url}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      expect(health.ok).toBe(true);
      expect(health.appId).toBe("inventory-demo");

      // Unauthenticated capabilities denied
      const unauthCap = await fetch(`${server1.url}/capabilities`);
      expect(unauthCap.status).toBe(401);

      // Authenticated capabilities returns backend description
      const capRes = await fetch(`${server1.url}/capabilities`, {
        headers: { Authorization: "Bearer read-token" },
      });
      expect(capRes.status).toBe(200);

      // Reader cannot create
      const deniedCreate = await fetch(`${server1.url}/inventory/products`, {
        method: "POST",
        headers: { Authorization: "Bearer read-token", "Content-Type": "application/json" },
        body: JSON.stringify({ sku: "SKU-001", name: "Widget" }),
      });
      expect(deniedCreate.status).toBe(401);

      // Create product
      const createRes = await fetch(`${server1.url}/inventory/products`, {
        method: "POST",
        headers: { Authorization: "Bearer write-token", "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: "SKU-001",
          name: "机械键盘",
          description: "Initial note",
          unit_price: "599.90",
          external_bigint: "9007199254740995",
          attributes: { switch: "brown", layout: 87 },
        }),
      });
      expect(createRes.status).toBe(201);
      expect(createRes.headers.get("etag")).toBe('"1"');
      const createdBody = (await createRes.json()) as { product: Record<string, unknown> };
      createdId = String(createdBody.product.id);
      expect(createdBody.product.sku).toBe("SKU-001");
      expect(createdBody.product.external_bigint).toBe("9007199254740995");

      // PATCH with valid If-Match, omitting description preserves it
      const patchRes = await fetch(`${server1.url}/inventory/products/${createdId}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer write-token",
          "Content-Type": "application/json",
          "If-Match": '"1"',
        },
        body: JSON.stringify({ name: "机械键盘 Pro" }),
      });
      expect(patchRes.status).toBe(200);
      expect(patchRes.headers.get("etag")).toBe('"2"');
      const patched = (await patchRes.json()) as { product: Record<string, unknown> };
      expect(patched.product.name).toBe("机械键盘 Pro");
      expect(patched.product.description).toBe("Initial note");

      // PATCH with stale If-Match returns 409 CONFLICT
      const conflictRes = await fetch(`${server1.url}/inventory/products/${createdId}`, {
        method: "PATCH",
        headers: {
          Authorization: "Bearer write-token",
          "Content-Type": "application/json",
          "If-Match": '"1"',
        },
        body: JSON.stringify({ name: "Should Fail" }),
      });
      expect(conflictRes.status).toBe(409);

      // Soft delete -> GET returns 404 -> Restore -> GET returns 200
      const delRes = await fetch(`${server1.url}/inventory/products/${createdId}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer write-token" },
      });
      expect(delRes.status).toBe(200);

      const getDeleted = await fetch(`${server1.url}/inventory/products/${createdId}`, {
        headers: { Authorization: "Bearer read-token" },
      });
      expect(getDeleted.status).toBe(404);

      const restoreRes = await fetch(`${server1.url}/inventory/products/${createdId}/restore`, {
        method: "POST",
        headers: { Authorization: "Bearer write-token" },
      });
      expect(restoreRes.status).toBe(200);
    } finally {
      await server1.close();
      await provider1.close();
    }

    // --- Boot #2 (fresh server & fresh SQLite handle on same file) ---
    const provider2 = new SqliteProvider({ filePath: dbPath, backendId: "sqlite-local-isolated", datasetId: "inv-p1" });
    const kernel2 = createInventoryKernel({
      sqlProvider: provider2,
      profileId: "inventory-sqlite",
      profileRevision: "rev-1",
    });
    const server2 = await startNodeHttpServer(createKernelHttpApp({ kernel: kernel2, authVerifier }), 0);

    try {
      const readAfterRestart = await fetch(`${server2.url}/inventory/products/${createdId}`, {
        headers: { Authorization: "Bearer read-token" },
      });
      expect(readAfterRestart.status).toBe(200);
      const body = (await readAfterRestart.json()) as { product: Record<string, unknown> };
      expect(body.product.name).toBe("机械键盘 Pro");
      expect(body.product.sku).toBe("SKU-001");
      expect(body.product.attributes).toEqual({ switch: "brown", layout: 87 });
    } finally {
      await server2.close();
      await provider2.close();
    }
  });
});
