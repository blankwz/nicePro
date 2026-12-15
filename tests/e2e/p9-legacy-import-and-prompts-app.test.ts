import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVerifier, ExecutionContext, SqlProvider } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import { LibSqlProvider } from "@nicepro/provider-libsql";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import { createKernelHttpApp, startNodeHttpServer } from "@nicepro/runtime-node";
import { exportMigrationBundle, importMigrationBundle } from "@nicepro/migration";
import type { SqlDialectFamily } from "@nicepro/query";
import {
  PROMPTS_ALL_TABLES,
  PROMPTS_ENTITIES,
  createPromptsKernel,
  initializePromptsSchema,
} from "@nicepro/app-prompts";
import { createHamsterNestKernel } from "@nicepro/app-hamsternest";

const requireFromSqlite = createRequire(
  pathToFileURL(path.resolve("packages/provider-sqlite/package.json")),
);
const BetterSqlite3 = requireFromSqlite("better-sqlite3") as new (file: string) => {
  exec(sql: string): void;
  prepare(sql: string): { run(...args: unknown[]): void };
  close(): void;
};

const authVerifier: AuthVerifier = {
  async verify(req) {
    if (req.headers.get("authorization") === "Bearer prompts-token") {
      return { id: "u1", scopes: ["read", "write"] };
    }
    return null;
  },
};

function makeCtx(): ExecutionContext {
  return {
    appId: "prompts-vault",
    profileId: "p9",
    profileRevision: "rev-1",
    requestId: "req-p9",
    principal: { id: "u1", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

async function runPromptsWorkflow(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
  profileId: string,
) {
  await initializePromptsSchema(provider, dialect);
  const kernel = createPromptsKernel({
    sqlProvider: provider,
    profileId,
    profileRevision: "rev-1",
  });
  const server = await startNodeHttpServer(createKernelHttpApp({ kernel, authVerifier }), 0);
  const headers = { Authorization: "Bearer prompts-token", "Content-Type": "application/json" };

  try {
    // 1. Create prompt
    const createRes = await fetch(`${server.url}/api/prompts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        slug: "code-review",
        title: "Code Review Checklist",
        category: "engineering",
        template: "Review {{lang}} PR for {{focus}}.",
        variables: ["lang", "focus"],
        tags: ["review", "quality"],
        pinned: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      prompt: { id: string; slug: string; pinned: boolean; use_count: number; np_revision: number };
    };
    expect(created.prompt.pinned).toBe(true);
    expect(created.prompt.use_count).toBe(0);

    // 2. Duplicate slug rejected as 409 CONFLICT
    const dupRes = await fetch(`${server.url}/api/prompts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        slug: "code-review",
        title: "Duplicate",
        template: "x",
      }),
    });
    expect(dupRes.status).toBe(409);

    // 3. Missing required variable rejected as 400
    const badRender = await fetch(`${server.url}/api/prompts/${created.prompt.id}/render`, {
      method: "POST",
      headers,
      body: JSON.stringify({ variables: { lang: "TypeScript" } }),
    });
    expect(badRender.status).toBe(400);

    // 4. Valid atomic render increments use_count and records prompt_runs
    const okRender = await fetch(`${server.url}/api/prompts/${created.prompt.id}/render`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        variables: { lang: "TypeScript", focus: "security" },
        note: "PR #42",
      }),
    });
    expect(okRender.status).toBe(200);
    const rendered = (await okRender.json()) as { rendered: string; useCount: number; runId: string };
    expect(rendered.rendered).toBe("Review TypeScript PR for security.");
    expect(rendered.useCount).toBe(1);

    const runsRes = await fetch(`${server.url}/api/prompts/${created.prompt.id}/runs`, { headers });
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as { runs: Array<{ id: string; rendered: string }> };
    expect(runsBody.runs.length).toBe(1);
    expect(runsBody.runs[0]?.id).toBe(rendered.runId);

    // 5. Search with LIKE escaping + CAS PATCH + soft delete & restore
    const searchRes = await fetch(`${server.url}/api/prompts/search?q=Checklist`, { headers });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { prompts: Array<{ id: string }> };
    expect(searchBody.prompts.some((p) => p.id === created.prompt.id)).toBe(true);

    // Stale If-Match rejected (revision was bumped to 2 by render)
    const stalePatch = await fetch(`${server.url}/api/prompts/${created.prompt.id}`, {
      method: "PATCH",
      headers: { ...headers, "If-Match": '"1"' },
      body: JSON.stringify({ title: "Stale" }),
    });
    expect(stalePatch.status).toBe(409);

    const okPatch = await fetch(`${server.url}/api/prompts/${created.prompt.id}`, {
      method: "PATCH",
      headers: { ...headers, "If-Match": '"2"' },
      body: JSON.stringify({ title: "Code Review v2" }),
    });
    expect(okPatch.status).toBe(200);

    expect(
      (await fetch(`${server.url}/api/prompts/${created.prompt.id}`, { method: "DELETE", headers })).status,
    ).toBe(200);
    expect(
      (await fetch(`${server.url}/api/prompts/${created.prompt.id}/restore`, { method: "POST", headers })).status,
    ).toBe(200);
  } finally {
    await server.close();
  }
}

describe("Route A & Route B: Legacy HamsterNest read-only importer + @nicepro/app-prompts new app pack", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p9-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("imports synthetic legacy HamsterNest SQLite (id, data JSON) read-only into nicePro with canonicalDigest verification", async () => {
    const legacyDbPath = path.join(tmpDir, "legacy-hamster.db");
    const legacyDb = new BetterSqlite3(legacyDbPath);
    try {
      for (const tbl of ["items", "inbox", "tasks", "annotations", "clipboard"]) {
        legacyDb.exec(`CREATE TABLE ${tbl} (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      }
      legacyDb
        .prepare("INSERT INTO items (id, data) VALUES (?, ?)")
        .run(
          "legacy-item-1",
          JSON.stringify({
            type: "link",
            title: "Legacy Article",
            content: "https://example.test/legacy",
            tags: ["archive"],
            source: "extension",
            source_url: "https://example.test/legacy",
            source_person: "alice",
            published_at: "2025-11-20 08:30:00",
            meta: { crypt: { alg: "aes-gcm", ct: "opaque" } },
            legacy_extra_field: "must-be-preserved",
            starred: true,
          }),
        );
      legacyDb
        .prepare("INSERT INTO annotations (id, data) VALUES (?, ?)")
        .run("ann-valid", JSON.stringify({ item_id: "legacy-item-1", quote: "hello", note: "good" }));
      legacyDb
        .prepare("INSERT INTO annotations (id, data) VALUES (?, ?)")
        .run("ann-orphan", JSON.stringify({ item_id: "missing-item", quote: "orphan", note: "skip" }));
    } finally {
      legacyDb.close();
    }

    const { rehearseLegacyImport } = (await import(
      pathToFileURL(path.resolve("scripts/import-hamsternest-legacy.mjs")).href
    )) as {
      rehearseLegacyImport: (opts: {
        sourceDbPath: string;
        bundleDir: string;
        targetDbPath: string;
      }) => Promise<{
        manifest: { canonicalDigest: string; entityCounts: Record<string, number> };
        imported: { importedRows: number; verifiedDigest: string };
        skippedOrphanAnnotations: number;
      }>;
    };

    const targetDbPath = path.join(tmpDir, "nicepro-imported.sqlite");
    const res = await rehearseLegacyImport({
      sourceDbPath: legacyDbPath,
      bundleDir: path.join(tmpDir, "legacy-bundle"),
      targetDbPath,
    });

    expect(res.manifest.entityCounts.items).toBe(1);
    expect(res.manifest.entityCounts.annotations).toBe(1);
    expect(res.skippedOrphanAnnotations).toBe(1);
    expect(res.imported.verifiedDigest).toBe(res.manifest.canonicalDigest);

    // Query imported item through nicePro HamsterNest kernel and verify legacy fields preserved
    const provider = new SqliteProvider({ filePath: targetDbPath });
    try {
      const kernel = createHamsterNestKernel({
        sqlProvider: provider,
        profileId: "imported",
        profileRevision: "rev-1",
      });
      const got = await kernel.executeOperation(
        "item.get",
        { params: { id: "legacy-item-1" } },
        {
          appId: "hamsternest",
          profileId: "imported",
          profileRevision: "rev-1",
          requestId: "r1",
          principal: { id: "u1", scopes: ["read"] },
          signal: new AbortController().signal,
        },
      );
      const item = (got.data as { item: Record<string, unknown> }).item;
      expect(item.published_at).toBe("2025-11-20 08:30:00");
      expect((item.meta as Record<string, unknown>).crypt).toEqual({ alg: "aes-gcm", ct: "opaque" });
      expect(((item.meta as Record<string, unknown>)._legacy as Record<string, unknown>).legacy_extra_field).toBe(
        "must-be-preserved",
      );
    } finally {
      await provider.close();
    }
  });

  it("runs @nicepro/app-prompts on SQLite real file and migrates to REAL Miniflare D1 with identical canonicalDigest", async () => {
    const sqlite = new SqliteProvider({
      filePath: path.join(tmpDir, "prompts-sqlite.sqlite"),
      backendId: "sqlite-prompts",
      datasetId: "ds-prompts-sqlite",
    });
    const mf = new Miniflare({
      modules: true,
      script: `export default { fetch() { return new Response("ok"); } };`,
      d1Databases: { NICEPRO_DB: "prompts-p9-d1" },
      d1Persist: path.join(tmpDir, "mf-prompts"),
    });
    const d1Db = (await mf.getD1Database("NICEPRO_DB")) as unknown as D1DatabaseLike;
    const d1 = new D1BindingProvider({ db: d1Db, backendId: "d1-prompts", datasetId: "ds-prompts-d1" });

    try {
      await runPromptsWorkflow(sqlite, "sqlite-family", "prompts-sqlite");

      // Migrate Prompts Vault from SQLite -> Miniflare D1
      const bundleDir = path.join(tmpDir, "prompts-bundle");
      const manifest = await exportMigrationBundle({
        provider: sqlite,
        appId: "prompts-vault",
        logicalSchemaVersion: 1,
        entities: PROMPTS_ENTITIES,
        entityOrder: ["prompts", "prompt_runs"],
        bundleDir,
        ctx: makeCtx(),
      });

      await initializePromptsSchema(d1, "sqlite-family");
      const imported = await importMigrationBundle({
        targetProvider: d1,
        targetDialect: "sqlite-family",
        appId: "prompts-vault",
        logicalSchemaVersion: 1,
        entities: PROMPTS_ENTITIES,
        bundleDir,
        ctx: makeCtx(),
      });
      expect(imported.verifiedDigest).toBe(manifest.canonicalDigest);
      expect(imported.importedRows).toBe(2); // 1 prompt + 1 prompt_run
    } finally {
      await sqlite.close();
      await d1.close();
      await mf.dispose();
    }
  }, 20000);

  it("runs @nicepro/app-prompts natively on REAL Miniflare D1", async () => {
    const mf = new Miniflare({
      modules: true,
      script: `export default { fetch() { return new Response("ok"); } };`,
      d1Databases: { NICEPRO_DB: "prompts-p9-d1-native" },
      d1Persist: path.join(tmpDir, "mf-prompts-native"),
    });
    const d1Db = (await mf.getD1Database("NICEPRO_DB")) as unknown as D1DatabaseLike;
    const d1 = new D1BindingProvider({ db: d1Db, backendId: "d1-prompts-native" });
    try {
      await runPromptsWorkflow(d1, "sqlite-family", "prompts-d1");
    } finally {
      await d1.close();
      await mf.dispose();
    }
  }, 20000);

  it.skipIf(!process.env.NICEPRO_PG_DSN)(
    "runs @nicepro/app-prompts on REAL Docker PostgreSQL",
    async () => {
      const pg = new PostgresProvider({ connectionString: process.env.NICEPRO_PG_DSN! });
      try {
        for (const t of PROMPTS_ALL_TABLES) {
          await pg.execute({ sql: `DROP TABLE IF EXISTS ${t}`, params: [], operationId: "clean", readOnly: false }, makeCtx());
        }
        await runPromptsWorkflow(pg, "postgres", "prompts-pg");
      } finally {
        await pg.close();
      }
    },
    20000,
  );

  it.skipIf(!process.env.NICEPRO_LIBSQL_URL)(
    "runs @nicepro/app-prompts on REAL Docker remote sqld (libSQL)",
    async () => {
      const libsql = new LibSqlProvider({ url: process.env.NICEPRO_LIBSQL_URL! });
      try {
        for (const t of PROMPTS_ALL_TABLES) {
          await libsql.execute({ sql: `DROP TABLE IF EXISTS ${t}`, params: [], operationId: "clean", readOnly: false }, makeCtx());
        }
        await runPromptsWorkflow(libsql, "sqlite-family", "prompts-sqld");
      } finally {
        await libsql.close();
      }
    },
    20000,
  );
});
