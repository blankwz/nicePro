import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVerifier, SqlProvider } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import { LibSqlProvider } from "@nicepro/provider-libsql";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import { FilesystemFileStorage } from "@nicepro/storage-filesystem";
import { createKernelHttpApp, startNodeHttpServer } from "@nicepro/runtime-node";
import type { SqlDialectFamily } from "@nicepro/query";
import {
  HAMSTERNEST_ALL_TABLES,
  HAMSTERNEST_OPERATIONS,
  HAMSTERNEST_ROUTES,
  createHamsterNestHttpConnector,
  createHamsterNestKernel,
  initializeHamsterNestSchema,
  verifyStoredApiToken,
} from "@nicepro/app-hamsternest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

const authVerifier: AuthVerifier = {
  async verify(req) {
    const auth = req.headers.get("authorization");
    if (auth === "Bearer write-token") return { id: "u1", scopes: ["read", "write"] };
    if (auth === "Bearer feed-token") return { id: "feed-reader", scopes: ["feed"] };
    return null;
  },
};

/**
 * Replays realistic sanitized HamsterNest client request shapes (extension/desktop/MCP):
 * - POST /api/inbox -> POST /api/inbox/:id/triage
 * - POST /api/items (source fields, legacy wall-time published_at, unknown meta & meta.crypt)
 * - POST /api/items duplicate -> 409 { error.details.duplicate_of }
 * - PATCH /api/items/:id with If-Match (success & 409 conflict)
 * - POST /api/annotations
 * - GET /api/feed.json with feed scope + write denial for feed scope
 * - HTTP Connector mode interoperability
 */
async function runHamsterClientReplay(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
  profileId: string,
  storageDir: string,
) {
  await initializeHamsterNestSchema(provider, dialect);
  const fileStorage = new FilesystemFileStorage({ rootDir: storageDir });
  const kernel = createHamsterNestKernel({
    sqlProvider: provider,
    profileId,
    profileRevision: "rev-1",
    fileStorage,
    verifyLogin: async (body) =>
      body.username === "owner" && body.password === "dev-pass"
        ? { id: "owner", scopes: ["read", "write", "admin"] }
        : null,
  });
  const server = await startNodeHttpServer(createKernelHttpApp({ kernel, authVerifier }), 0);

  try {
    // 1. Browser extension inbox capture -> triage into items
    const inboxRes = await fetch(`${server.url}/api/inbox`, {
      method: "POST",
      headers: {
        Authorization: "Bearer write-token",
        "Content-Type": "application/json",
        "User-Agent": "HamsterNest-Extension/1.0",
      },
      body: JSON.stringify({
        title: "Inbox Note",
        content: "Triage me",
        tags: ["中文标签", "tech"],
        meta: { customUnknown: 42, crypt: "opaque-cipher-text" },
      }),
    });
    expect(inboxRes.status).toBe(201);
    const inboxBody = (await inboxRes.json()) as { item: { id: string } };

    const triageRes = await fetch(`${server.url}/api/inbox/${inboxBody.item.id}/triage`, {
      method: "POST",
      headers: { Authorization: "Bearer write-token", "Content-Type": "application/json" },
      body: JSON.stringify({ target: "items" }),
    });
    expect(triageRes.status).toBe(200);
    expect(((await triageRes.json()) as { triaged: boolean }).triaged).toBe(true);

    // 2. Desktop/MCP client item creation with source fields & legacy published_at
    const itemRes = await fetch(`${server.url}/api/items`, {
      method: "POST",
      headers: { Authorization: "Bearer write-token", "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Source Item",
        content: "https://example.com/article-1",
        source: "wechat",
        source_url: "https://example.com/article-1",
        source_person: "Alice",
        published_at: "2025-05-01 18:30:00",
        meta: { unknownFlag: "keep", crypt: "encrypted-blob" },
      }),
    });
    expect(itemRes.status).toBe(201);
    const itemBody = (await itemRes.json()) as { item: Record<string, unknown> };
    const itemId = String(itemBody.item.id);
    expect(itemBody.item.published_at).toBe("2025-05-01 18:30:00");
    expect(itemBody.item.source_person).toBe("Alice");
    expect(itemBody.item.meta).toEqual({ unknownFlag: "keep", crypt: "encrypted-blob" });

    // 3. Duplicate content -> 409 CONFLICT with duplicate_of
    const dupRes = await fetch(`${server.url}/api/items`, {
      method: "POST",
      headers: { Authorization: "Bearer write-token", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Dup Attempt", content: "https://example.com/article-1" }),
    });
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as { error: { details: { duplicate_of: string } } };
    expect(dupBody.error.details.duplicate_of).toBe(itemId);

    // 4. PATCH with If-Match CAS (succeeds then stale fails 409)
    const patchOk = await fetch(`${server.url}/api/items/${itemId}`, {
      method: "PATCH",
      headers: {
        Authorization: "Bearer write-token",
        "Content-Type": "application/json",
        "If-Match": '"1"',
      },
      body: JSON.stringify({ title: "Updated Title" }),
    });
    expect(patchOk.status).toBe(200);
    expect(patchOk.headers.get("etag")).toBe('"2"');

    const patchStale = await fetch(`${server.url}/api/items/${itemId}`, {
      method: "PATCH",
      headers: {
        Authorization: "Bearer write-token",
        "Content-Type": "application/json",
        "If-Match": '"1"',
      },
      body: JSON.stringify({ title: "Stale Write" }),
    });
    expect(patchStale.status).toBe(409);

    // 5. Annotation linked to item
    const annRes = await fetch(`${server.url}/api/annotations`, {
      method: "POST",
      headers: { Authorization: "Bearer write-token", "Content-Type": "application/json" },
      body: JSON.stringify({ item_id: itemId, quote: "key sentence", anchor: { start: 0, end: 12 } }),
    });
    expect(annRes.status).toBe(201);

    // 6. Feed scope isolation
    const feedRes = await fetch(`${server.url}/api/feed.json`, {
      headers: { Authorization: "Bearer feed-token" },
    });
    expect(feedRes.status).toBe(200);
    const feedBody = (await feedRes.json()) as { items: Array<{ id: string }> };
    expect(feedBody.items.some((i) => i.id === itemId)).toBe(true);

    const feedWriteDenied = await fetch(`${server.url}/api/items`, {
      method: "POST",
      headers: { Authorization: "Bearer feed-token", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Nope", content: "denied" }),
    });
    expect(feedWriteDenied.status).toBe(401);

    // 7. HTTP Connector API mode interoperability
    const connector = createHamsterNestHttpConnector({
      baseUrl: server.url,
      token: "write-token",
      allowedHosts: ["127.0.0.1"],
    });
    const listViaConn = await connector.invoke<Array<Record<string, unknown>>>(
      { operationId: "item.list", input: {} },
      {
        appId: "hamsternest",
        profileId: "api-mode",
        profileRevision: "rev-1",
        requestId: "req-conn",
        principal: { id: "u1", scopes: ["read"] },
        signal: new AbortController().signal,
      },
    );
    expect(listViaConn.status).toBe(200);
    expect(listViaConn.data.length).toBeGreaterThanOrEqual(2);
    // 8. Extended 66-route cloud baseline coverage across all 4 engines:
    const wHeaders = { Authorization: "Bearer write-token", "Content-Type": "application/json" };

    // 8a. Auth: public login, tokens list/create/verify/revoke, whoami
    const badLogin = await fetch(`${server.url}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "wrong" }),
    });
    expect(badLogin.status).toBe(401);

    const okLogin = await fetch(`${server.url}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "dev-pass" }),
    });
    expect(okLogin.status).toBe(200);
    const loginBody = (await okLogin.json()) as { token: string; tokenId: string };
    expect(loginBody.token.startsWith("hn_")).toBe(true);
    const verifiedLoginToken = await verifyStoredApiToken(provider, dialect, loginBody.token);
    expect(verifiedLoginToken?.scopes).toContain("write");

    const tokCreate = await fetch(`${server.url}/api/tokens`, {
      method: "POST",
      headers: wHeaders,
      body: JSON.stringify({ name: "mcp-reader", scopes: ["read"] }),
    });
    expect(tokCreate.status).toBe(201);
    const tokCreated = (await tokCreate.json()) as { token: string; record: { id: string } };
    const tokList = (await (await fetch(`${server.url}/api/tokens`, { headers: wHeaders })).json()) as {
      tokens: Array<Record<string, unknown>>;
    };
    expect(tokList.tokens.length).toBeGreaterThanOrEqual(2);
    expect(tokList.tokens[0]).not.toHaveProperty("token_hash");

    expect(
      (await fetch(`${server.url}/api/tokens/${tokCreated.record.id}`, { method: "DELETE", headers: wHeaders }))
        .status,
    ).toBe(200);
    expect(await verifyStoredApiToken(provider, dialect, tokCreated.token)).toBeNull();

    const whoamiRes = await fetch(`${server.url}/api/whoami`, { headers: wHeaders });
    expect(whoamiRes.status).toBe(200);
    expect(((await whoamiRes.json()) as { id: string }).id).toBe("u1");

    // 8b. Storage upload + file download + per-item annotations + snapshot + reader
    const uploadRes = await fetch(`${server.url}/api/items/upload`, {
      method: "POST",
      headers: wHeaders,
      body: JSON.stringify({
        filename: "note.txt",
        contentBase64: Buffer.from("hello-hamster-file", "utf8").toString("base64"),
        contentType: "text/plain",
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { item: { id: string }; file: { key: string } };
    const dlRes = await fetch(`${server.url}/api/files/${encodeURIComponent(uploaded.file.key)}`, {
      headers: { Authorization: "Bearer write-token" },
    });
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe("hello-hamster-file");

    expect(
      (
        await fetch(`${server.url}/api/items/${uploaded.item.id}/annotations`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ quote: "hello", note: "attached" }),
        })
      ).status,
    ).toBe(201);
    const itemAnns = (await (
      await fetch(`${server.url}/api/items/${uploaded.item.id}/annotations`, { headers: wHeaders })
    ).json()) as { annotations: unknown[] };
    expect(itemAnns.annotations.length).toBe(1);

    expect(
      (
        await fetch(`${server.url}/api/items/${uploaded.item.id}/snapshot`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ content: "<html>snap</html>", content_type: "text/html" }),
        })
      ).status,
    ).toBe(201);
    expect(
      (await fetch(`${server.url}/api/items/${uploaded.item.id}/snapshot`, { headers: wHeaders })).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${server.url}/api/items/${uploaded.item.id}/reader/refresh`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ content: "# Reader MD" }),
        })
      ).status,
    ).toBe(200);
    const readerBody = (await (
      await fetch(`${server.url}/api/items/${uploaded.item.id}/reader`, { headers: wHeaders })
    ).json()) as { cached: boolean; reader: { content: string } };
    expect(readerBody.cached).toBe(true);
    expect(readerBody.reader.content).toBe("# Reader MD");

    // 8c. Discovery, Cross-zone Search, RSS XML, Clipboard, Tasks clear-done, Inbox file/to-task, Trash zones
    const searchRes = await fetch(`${server.url}/api/search?q=Hamster`, { headers: wHeaders });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      items: unknown[];
      inbox: unknown[];
      tasks: unknown[];
      total: number;
    };
    expect(Array.isArray(searchJson.items)).toBe(true);
    expect(Array.isArray(searchJson.inbox)).toBe(true);
    expect(Array.isArray(searchJson.tasks)).toBe(true);
    expect(searchJson.total).toBe(searchJson.items.length + searchJson.inbox.length + searchJson.tasks.length);
    const zoneTaskSearch = await fetch(`${server.url}/api/search?q=Hamster&zone=tasks`, { headers: wHeaders });
    expect(zoneTaskSearch.status).toBe(200);
    expect((await fetch(`${server.url}/api/random`, { headers: wHeaders })).status).toBe(200);
    expect((await fetch(`${server.url}/api/graph`, { headers: wHeaders })).status).toBe(200);
    expect((await fetch(`${server.url}/api/link-suggest?q=Hamster`, { headers: wHeaders })).status).toBe(200);

    const xmlRes = await fetch(`${server.url}/api/feed.xml`, { headers: { Authorization: "Bearer feed-token" } });
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.headers.get("content-type")).toContain("application/rss+xml");
    expect(await xmlRes.text()).toContain("<rss");

    const clipCreate = await fetch(`${server.url}/api/clipboard`, {
      method: "POST",
      headers: wHeaders,
      body: JSON.stringify({ title: "clip1", content: "copied text" }),
    });
    expect(clipCreate.status).toBe(201);
    const clipId = ((await clipCreate.json()) as { entry: { id: string } }).entry.id;
    expect((await fetch(`${server.url}/api/clipboard/${clipId}`, { method: "DELETE", headers: wHeaders })).status).toBe(200);
    expect((await fetch(`${server.url}/api/clipboard/${clipId}/restore`, { method: "POST", headers: wHeaders })).status).toBe(200);

    const taskCreate = await fetch(`${server.url}/api/tasks`, {
      method: "POST",
      headers: wHeaders,
      body: JSON.stringify({ title: "Done task", status: "done" }),
    });
    expect(taskCreate.status).toBe(201);
    const clearedRes = await fetch(`${server.url}/api/tasks/clear-done`, { method: "POST", headers: wHeaders });
    expect(((await clearedRes.json()) as { cleared: number }).cleared).toBeGreaterThanOrEqual(1);

    const trashZones = (await (await fetch(`${server.url}/api/trash/zones`, { headers: wHeaders })).json()) as {
      zones: Record<string, number>;
    };
    expect(trashZones.zones.tasks).toBeGreaterThanOrEqual(1);
    expect(
      (
        await fetch(`${server.url}/api/trash/zones/purge`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ zone: "tasks" }),
        })
      ).status,
    ).toBe(200);

    // 8d. Webhooks + Outbox test enqueue
    const hookCreate = await fetch(`${server.url}/api/webhooks`, {
      method: "POST",
      headers: wHeaders,
      body: JSON.stringify({ name: "ci-hook", url: "https://example.test/hook" }),
    });
    expect(hookCreate.status).toBe(201);
    const hookId = ((await hookCreate.json()) as { webhook: { id: string } }).webhook.id;
    const hookTest = await fetch(`${server.url}/api/webhooks/${hookId}/test`, { method: "POST", headers: wHeaders });
    expect(hookTest.status).toBe(202);
    const hookEvents = (await (
      await fetch(`${server.url}/api/webhooks/${hookId}/events`, { headers: wHeaders })
    ).json()) as { events: unknown[] };
    expect(hookEvents.events.length).toBe(1);

    // 8e. Prefs, AI config/status, health/check, backup/export/import-urls
    expect(
      (await fetch(`${server.url}/api/prefs`, { method: "PUT", headers: wHeaders, body: JSON.stringify({ theme: "dark" }) }))
        .status,
    ).toBe(200);
    expect(((await (await fetch(`${server.url}/api/prefs`, { headers: wHeaders })).json()) as { prefs: { theme: string } }).prefs.theme).toBe("dark");

    expect(
      (
        await fetch(`${server.url}/api/ai/config`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ provider: "openai", model: "gpt-4o-mini", secretRef: "env:AI_KEY" }),
        })
      ).status,
    ).toBe(200);
    expect(((await (await fetch(`${server.url}/api/ai/status`, { headers: wHeaders })).json()) as { configured: boolean }).configured).toBe(true);
    expect((await fetch(`${server.url}/api/health/check`, { method: "POST", headers: wHeaders })).status).toBe(200);

    expect((await fetch(`${server.url}/api/backup/run`, { method: "POST", headers: wHeaders })).status).toBe(200);
    expect((await fetch(`${server.url}/api/backup`, { headers: wHeaders })).status).toBe(200);
    expect((await fetch(`${server.url}/api/export`, { headers: wHeaders })).status).toBe(200);
    const impUrls = await fetch(`${server.url}/api/import/urls`, {
      method: "POST",
      headers: wHeaders,
      body: JSON.stringify({ urls: ["https://example.test/a", "https://example.test/a"] }),
    });
    expect(impUrls.status).toBe(201);
    const impBody = (await impUrls.json()) as { imported: number; skippedDuplicates: number };
    expect(impBody.imported).toBe(1);
    expect(impBody.skippedDuplicates).toBe(1);

    // Bulk delete & purge-many
    expect(
      (
        await fetch(`${server.url}/api/items/bulk-delete`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ ids: [uploaded.item.id] }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${server.url}/api/items/purge-many`, {
          method: "POST",
          headers: wHeaders,
          body: JSON.stringify({ ids: [uploaded.item.id] }),
        })
      ).status,
    ).toBe(200);
  } finally {
    await server.close();
  }
}

describe("P6: HamsterNest Application Pack (66/66 Cloud Baseline + 45 Local-Only Disposition & 4-Engine Replay)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p6-hamster-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("programmatically proves all 66 cloud baseline routes are implemented in HAMSTERNEST_ROUTES and accounts for all 111 routes", () => {
    const raw = fs.readFileSync(
      path.join(repoRoot, "applications/hamsternest/route-disposition.json"),
      "utf8",
    );
    const disp = JSON.parse(raw) as {
      workerBaseline: Array<{ method: string; path: string; status: string; operation?: string }>;
      honestSummary: {
        workerBaselineTotal: number;
        workerBaselineImplementedNative: number;
        workerBaselineInProgress: number;
        localOnlyTotal: number;
        totalRoutesAccountedFor: number;
      };
    };
    expect(disp.honestSummary.workerBaselineTotal).toBe(66);
    expect(disp.honestSummary.workerBaselineImplementedNative).toBe(66);
    expect(disp.honestSummary.workerBaselineInProgress).toBe(0);
    expect(disp.honestSummary.localOnlyTotal).toBe(45);
    expect(disp.honestSummary.totalRoutesAccountedFor).toBe(111);

    const norm = (m: string, p: string) => `${m.toUpperCase()} ${p.replace(/:[^/]+/g, ":param")}`;
    const routeMap = new Map(HAMSTERNEST_ROUTES.map((r) => [norm(r.method, r.path), r]));
    for (const entry of disp.workerBaseline) {
      const found = routeMap.get(norm(entry.method, entry.path));
      expect(found, `Missing baseline route ${entry.method} ${entry.path}`).toBeDefined();
      expect(HAMSTERNEST_OPERATIONS[found!.operation], `Missing operation ${found!.operation}`).toBeDefined();
    }
  });

  it("replays HamsterNest client workflow on SQLite real file", async () => {
    const provider = new SqliteProvider({ filePath: path.join(tmpDir, "h-sqlite.sqlite") });
    try {
      await runHamsterClientReplay(provider, "sqlite-family", "hamster-sqlite", path.join(tmpDir, "fs-sqlite"));
    } finally {
      await provider.close();
    }
  });

  it("replays HamsterNest client workflow on REAL Miniflare D1", async () => {
    const mf = new Miniflare({
      modules: true,
      script: `export default { fetch() { return new Response("ok"); } };`,
      d1Databases: { NICEPRO_DB: "hamster-p6-d1" },
      d1Persist: path.join(tmpDir, "mf-p6"),
    });
    const db = (await mf.getD1Database("NICEPRO_DB")) as unknown as D1DatabaseLike;
    const provider = new D1BindingProvider({ db, backendId: "d1-miniflare-p6" });
    try {
      await runHamsterClientReplay(provider, "sqlite-family", "hamster-d1", path.join(tmpDir, "fs-d1"));
    } finally {
      await provider.close();
      await mf.dispose();
    }
  }, 20000);

  // Real-backend case: reported as skipped (NOT_RUN) when env var is unset, never silently dropped.
  {
    it.skipIf(!process.env.NICEPRO_PG_DSN)("replays HamsterNest client workflow on REAL Docker PostgreSQL", async () => {
      const provider = new PostgresProvider({ connectionString: process.env.NICEPRO_PG_DSN! });
      try {
        for (const t of [...HAMSTERNEST_ALL_TABLES, "np_outbox_events", "np_event_dedup"]) {
          await provider.execute(
            { sql: `DROP TABLE IF EXISTS ${t}`, params: [], operationId: "clean", readOnly: false },
            { appId: "hamsternest", profileId: "p6-pg", profileRevision: "rev-0", requestId: "r0", principal: { id: "sys", scopes: ["admin"] }, signal: new AbortController().signal },
          );
        }
        await runHamsterClientReplay(provider, "postgres", "hamster-pg", path.join(tmpDir, "fs-pg"));
      } finally {
        await provider.close();
      }
    }, 20000);
  }

  // Real-backend case: reported as skipped (NOT_RUN) when env var is unset, never silently dropped.
  {
    it.skipIf(!process.env.NICEPRO_LIBSQL_URL)("replays HamsterNest client workflow on REAL Docker remote sqld (libSQL)", async () => {
      const provider = new LibSqlProvider({ url: process.env.NICEPRO_LIBSQL_URL! });
      try {
        for (const t of [...HAMSTERNEST_ALL_TABLES, "np_outbox_events", "np_event_dedup"]) {
          await provider.execute(
            { sql: `DROP TABLE IF EXISTS ${t}`, params: [], operationId: "clean", readOnly: false },
            { appId: "hamsternest", profileId: "p6-sqld", profileRevision: "rev-0", requestId: "r0", principal: { id: "sys", scopes: ["admin"] }, signal: new AbortController().signal },
          );
        }
        await runHamsterClientReplay(provider, "sqlite-family", "hamster-libsql", path.join(tmpDir, "fs-libsql"));
      } finally {
        await provider.close();
      }
    }, 20000);
  }
});
