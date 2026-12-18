import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cf-cockpit-studio-"));
process.env.CF_COCKPIT_HOME = tmpHome;

const {
  discoverNiceProWorkspace,
  extractNiceProRows,
  isReadOnlySql,
  registerStudioRoutes,
} = await import("../src/studio.js");
const { saveProjects } = await import("../src/store.js");

test("isReadOnlySql allows SELECT/WITH and blocks writes or multi-statement payloads", () => {
  assert.equal(isReadOnlySql("SELECT * FROM prompts LIMIT 10;"), true);
  assert.equal(isReadOnlySql("WITH a AS (SELECT 1) SELECT * FROM a"), true);
  assert.equal(isReadOnlySql("DELETE FROM prompts"), false);
  assert.equal(isReadOnlySql("UPDATE prompts SET title='x'"), false);
  assert.equal(isReadOnlySql("SELECT 1; DROP TABLE prompts"), false);
  assert.equal(isReadOnlySql("ATTACH DATABASE 'x.db' AS x"), false);
});

test("extractNiceProRows unwraps named envelopes, common keys, and raw arrays", () => {
  assert.equal(extractNiceProRows({ prompts: [{ id: "1" }] }, "prompts").length, 1);
  assert.equal(extractNiceProRows({ items: [{ id: "a" }, { id: "b" }] }).length, 2);
  assert.equal(extractNiceProRows([{ id: "raw" }]).length, 1);
});

test("connect-nicepro discovers apps, queries nicepro_http & sqlite with redaction, and probes health", async () => {
  // 1. Start mock nicePro HTTP server
  const mockServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, status: "healthy" }));
      return;
    }
    if (req.url === "/ready") {
      res.end(JSON.stringify({ ok: true, ready: true }));
      return;
    }
    if (req.url === "/api/prompts") {
      res.end(
        JSON.stringify({
          prompts: [
            { id: "p1", title: "SQL Reviewer", category: "dev", encrypted_secrets: "LEAK_ME_NOT" },
            { id: "p2", title: "Release Notes", category: "ops", encrypted_secrets: "" },
          ],
        })
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const port = (mockServer.address() as { port: number }).port;
  const mockUrl = `http://127.0.0.1:${port}`;

  try {
    // 2. Build mock nicePro workspace
    const mockRepo = path.join(tmpHome, "mock-nicepro");
    fs.mkdirSync(path.join(mockRepo, "applications", "prompts", "src"), { recursive: true });
    fs.mkdirSync(path.join(mockRepo, "deploy", "prompts", "data"), { recursive: true });
    fs.writeFileSync(
      path.join(mockRepo, "applications", "prompts", "src", "index.ts"),
      `
      export const DDL = \`CREATE TABLE IF NOT EXISTS prompts (id TEXT PRIMARY KEY, title TEXT)\`;
      export const OPS = { "prompt.list": { id: "prompt.list", template: "generic.list", entity: "prompts", listEnvelope: "prompts" } };
      export const ROUTES = [{ method: "GET", path: "/api/prompts", operation: "prompt.list" }];
      export const appManifest = { appId: "prompts-vault" };
      `,
      "utf-8"
    );
    const dbPath = path.join(mockRepo, "deploy", "prompts", "data", "prompts.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE prompts (id TEXT, title TEXT, encrypted_secrets TEXT);
             INSERT INTO prompts VALUES ('s1', 'Local Prompt', 'SECRET_VAL');`);
    db.close();
    fs.writeFileSync(
      path.join(mockRepo, "deploy", "prompts", "data", "console-state.json"),
      JSON.stringify({ activeProfileId: "local", profiles: [{ id: "local", engine: "sqlite", filename: "./prompts.sqlite" }] }),
      "utf-8"
    );
    fs.writeFileSync(
      path.join(mockRepo, "deploy", "prompts", "nicepro.deploy.json"),
      JSON.stringify({ app: "prompts-vault", stateFile: "./data/console-state.json", listen: { host: "127.0.0.1", port } }),
      "utf-8"
    );

    const discovered = discoverNiceProWorkspace(mockRepo);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].appId, "prompts-vault");
    assert.equal(discovered[0].baseUrl, mockUrl);
    assert.equal(discovered[0].localSqlitePath, dbPath);

    saveProjects([]);
    const app = new Hono();
    registerStudioRoutes(app);

    const connRes = await app.request("/api/projects/connect-nicepro", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo_dir: mockRepo }),
    });
    assert.equal(connRes.status, 200);
    const conn = (await connRes.json()) as any;
    assert.equal(conn.count, 1);

    // Query nicePro HTTP view with search + redaction
    const httpRes = await app.request("/api/projects/prompts-vault/studio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ view_id: "np-http-prompts", search: "sql" }),
    });
    assert.equal(httpRes.status, 200);
    const httpData = (await httpRes.json()) as any;
    assert.equal(httpData.source, "nicepro_http");
    assert.equal(httpData.rows.length, 1);
    assert.equal(httpData.rows[0].encrypted_secrets, "[已脱敏]");

    // Query direct SQLite view with redaction
    const sqlRes = await app.request("/api/projects/prompts-vault/studio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ view_id: "np-sqlite-prompts" }),
    });
    assert.equal(sqlRes.status, 200);
    const sqlData = (await sqlRes.json()) as any;
    assert.equal(sqlData.rows[0].encrypted_secrets, "[已脱敏]");

    // Health probe & patrol
    const stRes = await app.request("/api/projects/prompts-vault/nicepro/status");
    const st = (await stRes.json()) as any;
    assert.equal(st.online, true);
    assert.equal(st.ready, true);

    const pRes = await app.request("/api/projects/prompts-vault/patrol", { method: "POST", body: "{}" });
    const patrol = (await pRes.json()) as any;
    assert.equal(patrol.status, "ok");
  } finally {
    mockServer.close();
  }
});
