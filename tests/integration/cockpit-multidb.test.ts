import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";

let tmpHome = "";
let mockServer: http.Server | null = null;
let mockUrl = "";

describe("apps/cockpit multi-DB visualization & studio API", () => {
  beforeAll(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-cockpit-multidb-"));
    process.env.CF_COCKPIT_HOME = tmpHome;

    mockServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        res.end(JSON.stringify({ ok: true, status: "healthy" }));
        return;
      }
      if (req.url === "/ready") {
        res.end(JSON.stringify({ ok: true, ready: true, provider: "sqlite" }));
        return;
      }
      if (req.url === "/api/prompts") {
        res.end(
          JSON.stringify({
            prompts: [
              { id: "p1", title: "SQL Reviewer", category: "dev", encrypted_secrets: "DO_NOT_LEAK" },
              { id: "p2", title: "Release Notes", category: "ops", encrypted_secrets: "" },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => mockServer!.listen(0, "127.0.0.1", resolve));
    const port = (mockServer.address() as { port: number }).port;
    mockUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    const { closeAllStudioPools } = await import("../../apps/cockpit/src/studio-engines.js");
    closeAllStudioPools();
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
    }
    delete process.env.CF_COCKPIT_HOME;
    if (tmpHome && fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("discovers multi-DB console-state profiles, deduplicates views, separates SQL vs HTTP, and rejects plaintext secrets", async () => {
    const store = await import("../../apps/cockpit/src/store.js");
    const { registerStudioRoutes } = await import("../../apps/cockpit/src/studio.js");
    const { stripSourceSuffix, isReadOnlySql } = await import("../../apps/cockpit/src/studio-engines.js");

    expect(stripSourceSuffix("正式馆藏库 (Cloudflare D1)")).toBe("正式馆藏库");
    expect(stripSourceSuffix("提示词模板库 (实时 API)")).toBe("提示词模板库");
    expect(isReadOnlySql("SELECT * FROM items LIMIT 5;")).toBe(true);
    expect(isReadOnlySql("DELETE FROM items")).toBe(false);
    expect(isReadOnlySql("SELECT 1; DROP TABLE items")).toBe(false);

    // 1. Prepare two SQLite databases + console-state.json containing SQLite + PG + libSQL + D1 Binding
    const dbMainPath = path.join(tmpHome, "main.sqlite");
    const dbReplicaPath = path.join(tmpHome, "replica.sqlite");
    for (const [idx, dbPath] of [dbMainPath, dbReplicaPath].entries()) {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE prompts (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT, encrypted_secrets TEXT, payload TEXT);
        CREATE TABLE prompt_runs (id TEXT PRIMARY KEY, prompt_id TEXT, status TEXT);
        INSERT INTO prompts VALUES ('p1', 'SQL Reviewer', 'active', 'TOP_SECRET', '{"tags":["sql","review"]}');
        INSERT INTO prompts VALUES ('p2', 'Doc Writer', 'draft', '', '{"tags":["docs"]}');
        INSERT INTO prompt_runs VALUES ('r1', 'p1', 'ok');
      `);
      if (idx === 1) {
        db.exec(`
          INSERT INTO prompts VALUES ('p3', 'Extra In Replica', 'active', 'REPLICA_RAW_SECRET', '{}');
          CREATE TABLE extra_tags (item_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (item_id, tag));
          INSERT INTO extra_tags VALUES ('p1', 'sql'), ('p3', 'replica');
        `);
      }
      db.close();
    }

    const stateFile = path.join(tmpHome, "console-state.json");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        schemaVersion: 1,
        activeProfileId: "sqlite-main",
        profiles: [
          {
            id: "sqlite-main",
            appId: "prompts-vault",
            kind: "sql",
            provider: "sqlite",
            datasetId: "ds-1",
            connection: { filePath: "./main.sqlite" },
            verified: true,
          },
          {
            id: "pg-nas",
            appId: "prompts-vault",
            kind: "sql",
            provider: "postgres",
            datasetId: "ds-1",
            connection: { sslMode: "disable" },
            secretRefs: { connectionString: "env:NICEPRO_TEST_MISSING_PG_DSN" },
            verified: false,
          },
          {
            id: "libsql-edge",
            appId: "prompts-vault",
            kind: "sql",
            provider: "libsql",
            datasetId: "ds-1",
            connection: { url: "http://127.0.0.1:18080" },
            verified: false,
          },
          {
            id: "d1-worker-binding",
            appId: "prompts-vault",
            kind: "sql",
            provider: "d1",
            transport: "binding",
            datasetId: "ds-1",
            connection: { bindingName: "DB" },
            verified: false,
          },
        ],
      }),
      "utf-8",
    );

    store.saveProjects([
      {
        id: "prompts-vault",
        name: "Prompts Vault",
        description: "Multi-DB Test Project",
        worker_name: "",
        d1_id: "",
        d1_name: "",
        r2_bucket: "",
        r2_prefix: "",
        local_worker_dir: "",
        local_files_dir: "",
        local_sqlite_path: dbMainPath,
        nicepro: {
          app_id: "prompts-vault",
          base_url: mockUrl,
          console_url: `${mockUrl}/console`,
          state_file: stateFile,
          active_engine: "sqlite",
        },
        custom_domain: "",
        schema_docs: {
          tables: {
            prompts: { label: "提示词库", description: "提示词主表", json_columns: ["payload"] },
            prompt_runs: { label: "渲染历史", description: "执行记录" },
          },
          views: [
            {
              id: "curated-prompts",
              title: "精选提示词 (SQLite)",
              source: "sqlite",
              layout: "cards",
              sql: 'SELECT * FROM "prompts" LIMIT 20;',
            },
            {
              // 应被去重隐藏（同源同表已有精选视图）
              id: "np-sqlite-prompts",
              title: "提示词库 (SQLite)",
              source: "sqlite",
              layout: "table",
              sql: 'SELECT * FROM "prompts" LIMIT 80;',
            },
            {
              id: "np-http-prompts",
              title: "提示词模板库 (实时 API)",
              source: "nicepro_http",
              layout: "cards",
              endpoint: "/api/prompts",
              envelope: "prompts",
            },
          ],
        },
        updated_at: new Date().toISOString(),
      },
    ]);

    const app = new Hono();
    registerStudioRoutes(app);

    // 2. Check structured overview
    const ovRes = await app.request("/api/projects/prompts-vault/studio/overview");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as any;
    expect(ov.active_source_id).toBe("profile:sqlite-main");
    // 4 SQL profiles + 1 HTTP API (local_sqlite_path deduplicated against profile:sqlite-main!)
    expect(ov.data_sources.map((s: any) => s.id)).toEqual([
      "profile:sqlite-main",
      "profile:pg-nas",
      "profile:libsql-edge",
      "profile:d1-worker-binding",
      "nicepro_http",
    ]);

    const sqliteSrc = ov.data_sources.find((s: any) => s.id === "profile:sqlite-main");
    expect(sqliteSrc.category).toBe("sql");
    expect(sqliteSrc.status).toBe("ready");
    // Deduplicated views: only curated-prompts survives, suffix stripped!
    expect(sqliteSrc.views).toHaveLength(1);
    expect(sqliteSrc.views[0].title).toBe("精选提示词");

    const pgSrc = ov.data_sources.find((s: any) => s.id === "profile:pg-nas");
    expect(pgSrc.status).toBe("needs_env");

    const d1BindSrc = ov.data_sources.find((s: any) => s.id === "profile:d1-worker-binding");
    expect(d1BindSrc.status).toBe("binding_only");

    const httpSrc = ov.data_sources.find((s: any) => s.id === "nicepro_http");
    expect(httpSrc.category).toBe("http");
    expect(httpSrc.views[0].title).toBe("提示词模板库");

    // 3. Reject plaintext credential on POST /api/projects/:id/sources
    const badSrc = await app.request("/api/projects/prompts-vault/sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "postgres",
        label: "Bad PG",
        connection: { dsn: "postgres://admin:supersecret@127.0.0.1:5432/app" },
      }),
    });
    expect(badSrc.status).toBe(400);

    // 4. Attach replica SQLite source safely
    const addRes = await app.request("/api/projects/prompts-vault/sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "sqlite-replica",
        provider: "sqlite",
        label: "备份 SQLite 副本",
        connection: { filePath: dbReplicaPath },
      }),
    });
    expect(addRes.status).toBe(200);

    // 5. Inspect live SQLite source + verify TTL cache & ?refresh=1 bypass
    const insRes = await app.request(
      `/api/projects/prompts-vault/studio/source/${encodeURIComponent("profile:sqlite-main")}/inspect`,
    );
    expect(insRes.status).toBe(200);
    const ins = (await insRes.json()) as any;
    expect(ins.cached).toBe(false);
    expect(ins.source.status).toBe("online");
    expect(ins.source.tables.find((t: any) => t.name === "prompts").row_count).toBe(2);
    expect(ins.source.tables.find((t: any) => t.name === "prompts").pk).toBe("id");

    const insCachedRes = await app.request(
      `/api/projects/prompts-vault/studio/source/${encodeURIComponent("profile:sqlite-main")}/inspect`,
    );
    const insCached = (await insCachedRes.json()) as any;
    expect(insCached.cached).toBe(true);
    expect(insCached.source.latency_ms).toBe(0);

    const insRefreshRes = await app.request(
      `/api/projects/prompts-vault/studio/source/${encodeURIComponent("profile:sqlite-main")}/inspect?refresh=1`,
    );
    const insRefresh = (await insRefreshRes.json()) as any;
    expect(insRefresh.cached).toBe(false);

    // 5b. Verify LIMIT+1 COUNT elision accuracy on single-page, multi-page, last-page, and out-of-range page
    const p1 = (await (
      await app.request("/api/projects/prompts-vault/studio/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: "manual:sqlite-replica", table: "prompts", page: 1, limit: 2 }),
      })
    ).json()) as any;
    expect(p1.total).toBe(3);
    expect(p1.rows).toHaveLength(2);

    const p2 = (await (
      await app.request("/api/projects/prompts-vault/studio/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: "manual:sqlite-replica", table: "prompts", page: 2, limit: 2 }),
      })
    ).json()) as any;
    expect(p2.total).toBe(3);
    expect(p2.rows).toHaveLength(1);

    const pOut = (await (
      await app.request("/api/projects/prompts-vault/studio/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: "manual:sqlite-replica", table: "prompts", page: 5, limit: 2 }),
      })
    ).json()) as any;
    expect(pOut.total).toBe(3);
    expect(pOut.rows).toHaveLength(0);

    // 6. Paginated table browse with search + redaction
    const browseRes = await app.request("/api/projects/prompts-vault/studio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        table: "prompts",
        search: "Reviewer",
        page: 1,
        limit: 10,
      }),
    });
    expect(browseRes.status).toBe(200);
    const browse = (await browseRes.json()) as any;
    expect(browse.mode).toBe("table");
    expect(browse.total).toBe(1);
    expect(browse.rows[0].encrypted_secrets).toBe("[已脱敏]");

    // 7. Custom read-only SQL allowed & mutating SQL rejected
    const sqlOk = await app.request("/api/projects/prompts-vault/studio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        sql: "SELECT id, encrypted_secrets FROM prompts ORDER BY id ASC",
      }),
    });
    expect(sqlOk.status).toBe(200);
    expect(((await sqlOk.json()) as any).rows[0].encrypted_secrets).toBe("[已脱敏]");

    const sqlBad = await app.request("/api/projects/prompts-vault/studio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        sql: "DELETE FROM prompts",
      }),
    });
    expect(sqlBad.status).toBe(400);

    // 8. Multi-DB comparison detects parity (prompt_runs 1 == 1) and divergence (prompts 2 vs 3)
    const cmpRes = await app.request("/api/projects/prompts-vault/studio/compare");
    expect(cmpRes.status).toBe(200);
    const cmp = (await cmpRes.json()) as any;
    const promptsCmp = cmp.tables.find((t: any) => t.name === "prompts");
    const runsCmp = cmp.tables.find((t: any) => t.name === "prompt_runs");
    expect(promptsCmp.counts["profile:sqlite-main"]).toBe(2);
    expect(promptsCmp.counts["manual:sqlite-replica"]).toBe(3);
    expect(promptsCmp.consistent).toBe(false);
    expect(runsCmp.counts["profile:sqlite-main"]).toBe(1);
    expect(runsCmp.counts["manual:sqlite-replica"]).toBe(1);
    expect(runsCmp.consistent).toBe(true);

    // 8b. Cross-DB migration wizard: reject HTTP API, require confirm_replace, dry-run plan, upsert + create composite-PK table, verify raw un-redacted preservation & replace mode
    const badHttpPlan = await app.request("/api/projects/prompts-vault/studio/migrate/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "nicepro_http",
        target_id: "profile:sqlite-main",
      }),
    });
    expect(badHttpPlan.status).toBe(400);

    const planRes = await app.request("/api/projects/prompts-vault/studio/migrate/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "manual:sqlite-replica",
        target_id: "profile:sqlite-main",
        mode: "upsert",
        create_missing_tables: true,
      }),
    });
    expect(planRes.status).toBe(200);
    const planJson = (await planRes.json()) as any;
    const promptsPlan = planJson.plan.tables.find((t: any) => t.table === "prompts");
    const tagsPlan = planJson.plan.tables.find((t: any) => t.table === "extra_tags");
    expect(promptsPlan.status).toBe("ready");
    expect(promptsPlan.delta).toBe(1);
    expect(tagsPlan.status).toBe("will_create");
    expect(tagsPlan.pk_columns).toEqual(["item_id", "tag"]);

    // Replace without confirm_replace must be rejected
    const badReplace = await app.request("/api/projects/prompts-vault/studio/migrate/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "manual:sqlite-replica",
        target_id: "profile:sqlite-main",
        tables: ["prompts"],
        mode: "replace",
      }),
    });
    expect(badReplace.status).toBe(400);

    // Execute upsert + auto-create missing composite-PK table
    const execRes = await app.request("/api/projects/prompts-vault/studio/migrate/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "manual:sqlite-replica",
        target_id: "profile:sqlite-main",
        tables: ["prompts", "extra_tags"],
        mode: "upsert",
        create_missing_tables: true,
      }),
    });
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as any;
    expect(execJson.ok).toBe(true);
    expect(execJson.report.overall_parity_ok).toBe(true);
    expect(execJson.report.total_rows_written).toBe(5);

    // Verify raw secret column was copied faithfully (NOT overwritten with "[已脱敏]")
    const verifyDb = new DatabaseSync(dbMainPath, { readOnly: true });
    try {
      const p3Row = verifyDb.prepare("SELECT encrypted_secrets FROM prompts WHERE id = 'p3'").get() as {
        encrypted_secrets: string;
      };
      expect(p3Row.encrypted_secrets).toBe("REPLICA_RAW_SECRET");
      const tagCnt = verifyDb.prepare("SELECT COUNT(*) AS c FROM extra_tags").get() as { c: number };
      expect(tagCnt.c).toBe(2);
    } finally {
      verifyDb.close();
    }

    // Re-compare should now show prompts consistent (3 === 3) and extra_tags consistent (2 === 2)
    const cmpAfter = (await (await app.request("/api/projects/prompts-vault/studio/compare?refresh=1")).json()) as any;
    expect(cmpAfter.tables.find((t: any) => t.name === "prompts").consistent).toBe(true);
    expect(cmpAfter.tables.find((t: any) => t.name === "extra_tags").consistent).toBe(true);

    // 8c. Safe row insert / update / delete with dry_run SQL preview, redaction protection, composite PK & HTTP rejection
    const badHttpWrite = await app.request("/api/projects/prompts-vault/studio/row/insert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_id: "nicepro_http", table: "prompts", values: { id: "x", title: "x" } }),
    });
    expect(badHttpWrite.status).toBe(400);

    const insPreview = await app.request("/api/projects/prompts-vault/studio/row/insert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        table: "prompts",
        values: { id: "p4", title: "Created via Studio", status: "active", encrypted_secrets: "RAW_P4", payload: "{}" },
        dry_run: true,
      }),
    });
    expect(insPreview.status).toBe(200);
    const insPreviewJson = (await insPreview.json()) as any;
    expect(insPreviewJson.dry_run).toBe(true);
    expect(insPreviewJson.sql).toContain('INSERT INTO "prompts"');

    const insExec = await app.request("/api/projects/prompts-vault/studio/row/insert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        table: "prompts",
        values: { id: "p4", title: "Created via Studio", status: "active", encrypted_secrets: "RAW_P4", payload: "{}" },
      }),
    });
    expect(insExec.status).toBe(200);
    expect(((await insExec.json()) as any).affected_rows).toBe(1);

    // Update title while sending "[已脱敏]" on encrypted_secrets: MUST preserve original RAW_P4!
    const updExec = await app.request("/api/projects/prompts-vault/studio/row/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        table: "prompts",
        pk: { id: "p4" },
        changes: { title: "Updated via Studio", encrypted_secrets: "[已脱敏]" },
      }),
    });
    expect(updExec.status).toBe(200);
    expect(((await updExec.json()) as any).affected_rows).toBe(1);

    const checkMutDb = new DatabaseSync(dbMainPath, { readOnly: true });
    try {
      const p4 = checkMutDb.prepare("SELECT title, encrypted_secrets FROM prompts WHERE id = 'p4'").get() as {
        title: string;
        encrypted_secrets: string;
      };
      expect(p4.title).toBe("Updated via Studio");
      expect(p4.encrypted_secrets).toBe("RAW_P4");
    } finally {
      checkMutDb.close();
    }

    // Delete without confirm must fail (400); with confirm succeeds on both single PK and composite PK
    const badDel = await app.request("/api/projects/prompts-vault/studio/row/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_id: "profile:sqlite-main", table: "prompts", pk: { id: "p4" } }),
    });
    expect(badDel.status).toBe(400);

    const delOk = await app.request("/api/projects/prompts-vault/studio/row/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_id: "profile:sqlite-main", table: "prompts", pk: { id: "p4" }, confirm: true }),
    });
    expect(delOk.status).toBe(200);
    expect(((await delOk.json()) as any).affected_rows).toBe(1);

    const delComposite = await app.request("/api/projects/prompts-vault/studio/row/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        table: "extra_tags",
        pk: { item_id: "p3", tag: "replica" },
        confirm: true,
      }),
    });
    expect(delComposite.status).toBe(200);
    expect(((await delComposite.json()) as any).affected_rows).toBe(1);

    // 8d. EXPLAIN query plan (index lookup vs full scan + mutating SQL rejection) & saved queries persistence
    const expIdx = await app.request("/api/projects/prompts-vault/studio/explain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        sql: "SELECT * FROM prompts WHERE id = 'p1'",
      }),
    });
    expect(expIdx.status).toBe(200);
    const expIdxJson = (await expIdx.json()) as any;
    expect(expIdxJson.plan.uses_index).toBe(true);
    expect(expIdxJson.plan.verdict).toBe("index");

    const expScan = await app.request("/api/projects/prompts-vault/studio/explain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "profile:sqlite-main",
        sql: "SELECT * FROM prompts WHERE title = 'Doc Writer'",
      }),
    });
    expect(expScan.status).toBe(200);
    expect(((await expScan.json()) as any).plan.has_full_scan).toBe(true);

    const expMut = await app.request("/api/projects/prompts-vault/studio/explain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_id: "profile:sqlite-main", sql: "DELETE FROM prompts" }),
    });
    expect(expMut.status).toBe(400);

    const saveQ = await app.request("/api/projects/prompts-vault/studio/saved-queries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "活跃提示词", sql: "SELECT id, title FROM prompts WHERE status = 'active' LIMIT 20" }),
    });
    expect(saveQ.status).toBe(200);
    expect(((await saveQ.json()) as any).saved_queries.some((q: any) => q.label === "活跃提示词")).toBe(true);

    const saveBad = await app.request("/api/projects/prompts-vault/studio/saved-queries", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "危险语句", sql: "DROP TABLE prompts" }),
    });
    expect(saveBad.status).toBe(400);

    const delQ = await app.request(
      `/api/projects/prompts-vault/studio/saved-queries?label=${encodeURIComponent("活跃提示词")}`,
      { method: "DELETE" }
    );
    expect(delQ.status).toBe(200);
    expect(((await delQ.json()) as any).saved_queries.some((q: any) => q.label === "活跃提示词")).toBe(false);

    // 8e. ER relation inference (prompt_runs.prompt_id -> prompts.id) & in-place table/column Chinese notes persistence
    const relInspect = (await (
      await app.request(
        `/api/projects/prompts-vault/studio/source/${encodeURIComponent("profile:sqlite-main")}/inspect?refresh=1`,
      )
    ).json()) as any;
    expect(
      relInspect.source.relations.some(
        (r: any) => r.from_table === "prompt_runs" && r.from_column === "prompt_id" && r.to_table === "prompts"
      )
    ).toBe(true);

    const docRes = await app.request("/api/projects/prompts-vault/studio/table-doc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        table: "prompts",
        label: "核心提示词库",
        description: "存放全站复用的提示词模板",
        column_notes: { title: "模板标题", status: "发布状态" },
      }),
    });
    expect(docRes.status).toBe(200);
    const docAfterInspect = (await (
      await app.request(
        `/api/projects/prompts-vault/studio/source/${encodeURIComponent("profile:sqlite-main")}/inspect`,
      )
    ).json()) as any;
    const promptsDoc = docAfterInspect.source.tables.find((t: any) => t.name === "prompts");
    expect(promptsDoc.label).toBe("核心提示词库");
    expect(promptsDoc.description).toBe("存放全站复用的提示词模板");
    expect(promptsDoc.column_notes.title).toBe("模板标题");

    // 9. Query nicePro HTTP view with redaction
    const httpRes = await app.request("/api/projects/prompts-vault/studio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "nicepro_http",
        view_id: "np-http-prompts",
      }),
    });
    expect(httpRes.status).toBe(200);
    const httpData = (await httpRes.json()) as any;
    expect(httpData.rows).toHaveLength(2);
    expect(httpData.rows[0].encrypted_secrets).toBe("[已脱敏]");

    // 10. Remove manually attached source
    const delRes = await app.request("/api/projects/prompts-vault/sources/manual:sqlite-replica", {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    const delData = (await delRes.json()) as any;
    expect(delData.data_sources.some((s: any) => s.id === "manual:sqlite-replica")).toBe(false);
  });
});
