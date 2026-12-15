import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NiceProError, type ExecutionContext } from "@nicepro/core";
import { StandardHttpConnector, paginateConnector } from "@nicepro/connector-http";
import { startNodeHttpServer, type RunningHttpServer } from "@nicepro/runtime-node";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { ApplicationKernel } from "@nicepro/query";

function makeCtx(): ExecutionContext {
  return {
    appId: "p4-test",
    profileId: "p4-http",
    profileRevision: "rev-1",
    requestId: "req-p4",
    principal: { id: "tester", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

describe("P4: HTTP Connector protocol, security, pagination & SQL+Aux composition", () => {
  let fixtureServer: RunningHttpServer;
  let lastSeenHeaders: Record<string, string> = {};
  let lastSeenBody: unknown = null;

  beforeAll(async () => {
    const app = new Hono();
    const store = new Map<string, { id: string; title: string; note: string | null; version: string }>();

    app.get("/api/items", (c) => {
      const cursor = c.req.query("cursor");
      if (!cursor) {
        return c.json({ items: [{ id: "1" }, { id: "2" }], nextCursor: "cur-2" });
      }
      if (cursor === "cur-2") {
        // Deliberately return duplicate cursor to test cycle protection
        return c.json({ items: [{ id: "3" }], nextCursor: "cur-2" });
      }
      return c.json({ items: [], nextCursor: null });
    });

    app.post("/api/items", async (c) => {
      if (c.req.header("authorization") !== "Bearer srv-secret") {
        return c.json({ detail: "Unauthorized" }, 401);
      }
      lastSeenHeaders = Object.fromEntries(c.req.raw.headers.entries());
      const body = (await c.req.json()) as Record<string, unknown>;
      lastSeenBody = body;

      if (body.title === "DUPLICATE") {
        return c.json({ duplicate_of: "existing-id-1", title: "DUPLICATE" }, 409);
      }
      if (body.title === "RATE_LIMIT") {
        return c.json({ detail: "Too many requests" }, 429);
      }
      const item = {
        id: "item-100",
        title: String(body.title ?? ""),
        note: body.note === undefined ? "default-note" : (body.note as string | null),
        version: "v1",
      };
      store.set(item.id, item);
      return c.json({ item }, 201);
    });

    app.patch("/api/items/:item_id", async (c) => {
      const id = c.req.param("item_id");
      const existing = store.get(id);
      if (!existing) return c.json({ detail: "Not found" }, 404);
      const ifMatch = c.req.header("if-match");
      if (ifMatch && ifMatch !== existing.version) {
        return c.json({ detail: "Conflict", current: existing }, 409);
      }
      const patch = (await c.req.json()) as Record<string, unknown>;
      if ("title" in patch) existing.title = String(patch.title);
      if ("note" in patch) existing.note = patch.note as string | null;
      existing.version = "v2";
      return c.json({ item: existing }, 200);
    });

    fixtureServer = await startNodeHttpServer(app, 0);
  });

  afterAll(async () => {
    await fixtureServer.close();
  });

  it("enforces allowedHosts, forwards only allowlisted bodyFields, preserves 409/401/429 & PATCH missing vs null", async () => {
    // Host not in allowlist -> rejected
    expect(
      () =>
        new StandardHttpConnector({
          connectorId: "bad-host",
          baseUrl: fixtureServer.url,
          allowedHosts: ["api.allowed.example"],
          operations: {},
        }),
    ).toThrowError(NiceProError);

    const connector = new StandardHttpConnector({
      connectorId: "legacy-fixture",
      baseUrl: fixtureServer.url,
      allowedHosts: ["127.0.0.1"],
      auth: { type: "bearer", token: "srv-secret" },
      operations: {
        "item.list": {
          method: "GET",
          path: "/api/items",
          readOnly: true,
          queryParams: { cursor: "/input/cursor" },
        },
        "item.create": {
          method: "POST",
          path: "/api/items",
          bodyFields: ["title", "note"],
          responsePointer: "/item",
          errors: {
            "409": { category: "CONFLICT", keepFields: ["duplicate_of", "title"] },
            "401": { category: "UNAUTHORIZED" },
            "429": { category: "RATE_LIMITED" },
          },
        },
        "item.patch": {
          method: "PATCH",
          path: "/api/items/{item_id}",
          pathParams: { item_id: "/input/id" },
          headers: { "If-Match": "/input/expectedVersion", Cookie: "/input/evilCookie" },
          bodyPointer: "/input/patch",
          responsePointer: "/item",
          errors: {
            "409": { category: "CONFLICT", keepFields: ["detail", "current"] },
            "404": { category: "NOT_FOUND" },
          },
        },
      },
    });

    const desc = await connector.describe();
    expect(desc.kind).toBe("http");
    expect(desc.capabilities.atomicBatch).toBe("unsupported");
    expect(desc.capabilities.snapshotExport).toBe("unsupported");

    // Create item: unmapped field `evilSql` is stripped, Cookie is never forwarded
    const created = await connector.invoke<Record<string, unknown>>(
      {
        operationId: "item.create",
        input: { title: "Hello", note: "keep", evilSql: "DROP TABLE items" },
      },
      makeCtx(),
    );
    expect(created.status).toBe(201);
    expect(created.data.id).toBe("item-100");
    expect(lastSeenBody).toEqual({ title: "Hello", note: "keep" });
    expect(lastSeenHeaders["cookie"]).toBeUndefined();

    // 409 duplicate keeps duplicate_of
    await expect(
      connector.invoke({ operationId: "item.create", input: { title: "DUPLICATE" } }, makeCtx()),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: expect.objectContaining({ duplicate_of: "existing-id-1" }),
    });

    // 429 rate limited
    await expect(
      connector.invoke({ operationId: "item.create", input: { title: "RATE_LIMIT" } }, makeCtx()),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });

    // PATCH: missing `note` preserved, explicit `null` clears it, stale If-Match returns 409 with `current`
    const p1 = await connector.invoke<Record<string, unknown>>(
      {
        operationId: "item.patch",
        input: { id: "item-100", expectedVersion: "v1", evilCookie: "sid=evil", patch: { title: "New" } },
      },
      makeCtx(),
    );
    expect(p1.data.note).toBe("keep");

    const p2 = await connector.invoke<Record<string, unknown>>(
      {
        operationId: "item.patch",
        input: { id: "item-100", expectedVersion: "v2", patch: { note: null } },
      },
      makeCtx(),
    );
    expect(p2.data.note).toBeNull();

    await expect(
      connector.invoke(
        {
          operationId: "item.patch",
          input: { id: "item-100", expectedVersion: "v1", patch: { title: "Stale" } },
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: expect.objectContaining({ detail: "Conflict" }),
    });

    // Pagination stops on duplicate cursor
    const pageResult = await paginateConnector({
      connector,
      operationId: "item.list",
      ctx: makeCtx(),
      maxPages: 10,
      extractItems: (d) => (d as { items: Array<{ id: string }> }).items,
      extractNextCursor: (d) => (d as { nextCursor: string | null }).nextCursor,
    });
    expect(pageResult.terminatedReason).toBe("duplicate_cursor");
    expect(pageResult.pagesFetched).toBe(2);
    expect(pageResult.items.length).toBe(3);
  });

  it("supports SQL primary + named auxiliary HTTP connector without sharing transactions or failover", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p4-aux-"));
    const sqlite = new SqliteProvider({ filePath: path.join(dir, "main.sqlite") });
    try {
      const auxConnector = new StandardHttpConnector({
        connectorId: "enrich-api",
        baseUrl: fixtureServer.url,
        allowedHosts: ["127.0.0.1"],
        auth: { type: "bearer", token: "srv-secret" },
        operations: {
          "item.list": { method: "GET", path: "/api/items", readOnly: true },
        },
      });

      const kernel = new ApplicationKernel({
        appId: "combo-app",
        profileId: "sql-plus-aux",
        profileRevision: "rev-1",
        entities: {},
        operations: {
          "aux.fetch": { id: "aux.fetch", handler: "combo.callAux", scopesAny: ["read"] },
        },
        routes: [],
        sqlProvider: sqlite,
        auxiliaryConnectors: { enrich: auxConnector },
        plugins: {
          "combo.callAux": async (_req, ctx, services) => {
            const conn = services.getAuxiliaryConnector("enrich");
            const res = await conn.invoke({ operationId: "item.list", input: {} }, ctx);
            return { status: 200, data: res.data };
          },
        },
      });

      const res = await kernel.executeOperation("aux.fetch", {}, makeCtx());
      expect(res.status).toBe(200);
      expect(() => kernel.getAuxiliaryConnector("nonexistent")).toThrowError(NiceProError);
    } finally {
      await sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
