import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Miniflare } from "miniflare";
import { describe, expect, it } from "vitest";
import type { ExecutionContext } from "@nicepro/core";
import { D1BindingProvider, D1RestProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import { runSqlProviderContractSuite } from "@nicepro/testing";
import { createWorkersKernelApp } from "@nicepro/runtime-workers";
import { createInventoryKernel, initializeInventorySchema } from "@nicepro/app-inventory";

async function createRealMiniflareD1(persistDir: string): Promise<{
  mf: Miniflare;
  db: D1DatabaseLike;
  close: () => Promise<void>;
}> {
  const mf = new Miniflare({
    modules: true,
    script: `export default { fetch() { return new Response("ok"); } };`,
    d1Databases: { NICEPRO_DB: "nicepro-test-d1-miniflare" },
    d1Persist: persistDir,
  });
  const db = (await mf.getD1Database("NICEPRO_DB")) as unknown as D1DatabaseLike;
  return {
    mf,
    db,
    close: async () => {
      await mf.dispose();
    },
  };
}

function makeCtx(): ExecutionContext {
  return {
    appId: "p3-d1-test",
    profileId: "d1-profile",
    profileRevision: "rev-1",
    requestId: "req-p3",
    principal: { id: "tester", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

// 1. Run exact same shared SQL Provider Contract Suite on REAL Miniflare (workerd) D1Database
runSqlProviderContractSuite("D1 Binding (REAL Miniflare workerd D1)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p3-mf-d1-"));
  const mfD1 = await createRealMiniflareD1(dir);
  const provider = new D1BindingProvider({ db: mfD1.db, backendId: "d1-miniflare-local" });
  return {
    provider,
    dialect: "sqlite-family",
    cleanup: async () => {
      await provider.close();
      await mfD1.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
});

describe("P3: D1 Binding (Miniflare) vs D1 REST capability & failure semantics", () => {
  it("D1 Binding declares interactiveTransactions=unsupported and works inside Workers Hono runtime", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p3-mf-workers-"));
    const mfD1 = await createRealMiniflareD1(dir);
    try {
      const provider = new D1BindingProvider({ db: mfD1.db, backendId: "d1-miniflare-local" });
      const desc = await provider.describe();
      expect(desc.provider).toBe("d1");
      expect(desc.transport).toBe("d1-binding");
      expect(desc.capabilities.atomicBatch).toBe("supported");
      expect(desc.capabilities.interactiveTransactions).toBe("unsupported");

      await initializeInventorySchema(provider, "sqlite-family");
      const kernel = createInventoryKernel({
        sqlProvider: provider,
        profileId: "workers-d1",
        profileRevision: "rev-1",
      });
      const app = createWorkersKernelApp({
        kernel,
        authVerifier: {
          async verify(req) {
            return req.headers.get("authorization") === "Bearer ok"
              ? { id: "w-user", scopes: ["inventory.read", "inventory.write"] }
              : null;
          },
        },
      });

      const createRes = await app.fetch(
        new Request("http://worker.local/inventory/products", {
          method: "POST",
          headers: { Authorization: "Bearer ok", "Content-Type": "application/json" },
          body: JSON.stringify({ sku: "W-001", name: "Workers Product" }),
        }),
      );
      expect(createRes.status).toBe(201);
    } finally {
      await mfD1.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("D1 REST refuses unverified atomicBatch and maps write timeout to non-retryable COMMIT_UNKNOWN", async () => {
    const rest = new D1RestProvider({
      accountId: "acc-test",
      databaseId: "db-test",
      apiToken: "secret-cf-token",
      timeoutMs: 200,
      fetchFn: async (_url, init) => {
        await new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("The operation was aborted");
            e.name = "AbortError";
            rej(e);
          });
        });
        return new Response("{}");
      },
    });

    const desc = await rest.describe();
    expect(desc.transport).toBe("d1-rest");
    expect(desc.capabilities.atomicBatch).toBe("unverified");
    expect(desc.capabilities.interactiveTransactions).toBe("unsupported");

    await expect(rest.atomicBatch([], makeCtx())).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
    });

    await expect(
      rest.execute(
        { sql: "INSERT INTO t VALUES (?)", params: [{ type: "text", value: "x" }], operationId: "op.w", readOnly: false },
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      code: "COMMIT_UNKNOWN",
      retryable: false,
    });

    const okRest = new D1RestProvider({
      accountId: "acc-test",
      databaseId: "db-test",
      apiToken: "secret-cf-token",
      fetchFn: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { sql: string; params: unknown[] };
        expect(parsed.params).toEqual(["v1", 1]);
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ success: true, results: [{ id: "1" }], meta: { changes: 0 } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const res = await okRest.execute(
      {
        sql: "SELECT id FROM t WHERE k = ? AND flag = ?",
        params: [
          { type: "text", value: "v1" },
          { type: "boolean", value: true },
        ],
        operationId: "op.r",
        readOnly: true,
      },
      makeCtx(),
    );
    expect(res.rows).toEqual([{ id: "1" }]);
  });
});
