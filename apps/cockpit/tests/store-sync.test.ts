import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// store.js 按 CF_COCKPIT_HOME 解析 data/backups（默认项目根，不依赖 cwd）。
// 必须在导入前设置环境变量实现测试隔离；node:test 每文件独立进程，不污染真实数据。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cf-cockpit-test-"));
process.env.CF_COCKPIT_HOME = tmpRoot;
process.chdir(tmpRoot);

const store = await import("../src/store.js");
const { registerSyncRoutes, encodeR2Key, buildRestoreStatements } = await import("../src/sync.js");
const { Hono } = await import("hono");

function newApp() {
  const app = new Hono();
  registerSyncRoutes(app);
  return app;
}

async function jsonReq(app: ReturnType<typeof newApp>, url: string, method: string, body?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() as Record<string, unknown> };
}

test("project routes round-trip persistence and reject empty names", async () => {
  fs.writeFileSync(path.join("data", "projects.json"), "[]", "utf-8");
  const app = newApp();

  const bad = await jsonReq(app, "/api/projects", "POST", { name: "   " });
  assert.equal(bad.status, 400);

  const created = await jsonReq(app, "/api/projects", "POST", {
    name: "Alpha Beta", worker_name: "w1", custom_domain: "https://alpha.example.com",
  });
  assert.equal(created.status, 200);
  assert.equal((created.data.project as Record<string, unknown>).id, "alpha-beta");

  const listed = await jsonReq(app, "/api/projects", "GET");
  assert.equal((listed.data.projects as unknown[]).length, 1);
});

test("project update preserves schema_docs and unsubmitted custom_domain, but explicit values win", async () => {
  const app = newApp();
  const list = store.loadProjects();
  assert.ok(list.length >= 1);
  const target = list[list.length - 1];
  // 模拟 AI 导入写入了 schema_docs
  const withDocs = list.map((p) => p.id === target.id
    ? { ...p, schema_docs: { architecture_summary: "说明", saved_queries: [{ label: "查", sql: "SELECT 1" }] } }
    : p);
  store.saveProjects(withDocs);

  const updated = await jsonReq(app, "/api/projects", "POST", {
    id: target.id, name: target.name, worker_name: "w2",
  });
  assert.equal(updated.status, 200);
  const saved = store.loadProjects().find((p) => p.id === target.id);
  assert.equal(saved?.worker_name, "w2");
  assert.equal(saved?.custom_domain, target.custom_domain, "未提交 custom_domain 时应保留原值");
  assert.equal(saved?.schema_docs?.architecture_summary, "说明", "更新不应丢失 AI 导入的 schema_docs");

  const cleared = await jsonReq(app, "/api/projects", "POST", {
    id: target.id, name: target.name, custom_domain: "https://new.example.com",
  });
  assert.equal(cleared.status, 200);
  assert.equal(store.loadProjects().find((p) => p.id === target.id)?.custom_domain, "https://new.example.com");
});

test("delete project removes only the targeted binding", async () => {
  const app = newApp();
  await jsonReq(app, "/api/projects", "POST", { name: "Temp One" });
  const before = store.loadProjects().map((p) => p.id);
  const res = await jsonReq(app, "/api/projects/temp-one", "DELETE");
  assert.equal(res.status, 200);
  const after = store.loadProjects().map((p) => p.id);
  assert.ok(after.length === before.length - 1);
  assert.ok(!after.includes("temp-one"));
});

test("sync history keeps newest first and caps at 200 records", () => {
  for (let i = 0; i < 205; i++) {
    store.appendSyncHistory({
      kind: "r2_push", target: `bucket-${i}`, status: "ok",
      summary: `#${i}`, duration_ms: i,
    });
  }
  const history = store.loadSyncHistory();
  assert.equal(history.length, 200);
  assert.equal(history[0].target, "bucket-204", "最新记录应排在最前");
  assert.equal(history[199].target, "bucket-5");
});

test("stored log queries filter by worker, errors, keyword and skip corrupt lines", () => {
  const entry = (worker: string, isError: boolean, url: string) => ({
    id: `${worker}-${url}`, worker, timestamp: new Date().toISOString(),
    outcome: isError ? "exception" : "ok", is_error: isError, method: "GET", url,
    status: isError ? 500 : 200, logs: [], exceptions: [], raw: {},
  });
  store.appendLogEntry(entry("w-a", false, "/api/one"));
  store.appendLogEntry(entry("w-a", true, "/api/two"));
  store.appendLogEntry(entry("w-b", false, "/api/three"));
  fs.appendFileSync(path.join("data", "tail-logs.ndjson"), "{corrupt\n", "utf-8");

  assert.equal(store.queryStoredLogs({ worker: "w-a" }).length, 2);
  assert.equal(store.queryStoredLogs({ onlyErrors: true }).length, 1);
  assert.equal(store.queryStoredLogs({ q: "THREE" }).length, 1);
  assert.equal(store.queryStoredLogs({ limit: 5000 }).length, 3, "limit 应被钳制到不超过实际行数");
  assert.equal(store.queryStoredLogs({ limit: 0 }).length, 3, "limit 最小为 1 但结果以实际为准");
});

test("sql history caps at 100 entries", () => {
  store.saveSqlHistory(Array.from({ length: 150 }, (_, i) => ({
    id: `q${i}`, db_id: "db", sql: `SELECT ${i}`, created_at: new Date().toISOString(),
  })));
  assert.equal(store.loadSqlHistory().length, 100);
});

test("encodeR2Key encodes each path segment without touching separators", () => {
  assert.equal(encodeR2Key("files/a b/c.png"), "files/a%20b/c.png");
  assert.equal(encodeR2Key("文件/名.txt"), `${encodeURIComponent("文件")}/${encodeURIComponent("名.txt")}`);
  assert.equal(encodeR2Key("plain.txt"), "plain.txt");
});

test("D1 restore rejects unknown and path-traversal filenames before any Cloudflare call", async () => {
  const app = newApp();
  const missing = await jsonReq(app, "/api/d1/db-1/restore", "POST", { filename: "nope.json" });
  assert.equal(missing.status, 404);

  const traversal = await jsonReq(app, "/api/d1/db-1/restore", "POST", { filename: "../../secret.json" });
  assert.equal(traversal.status, 404, "filename 必须先取 basename，逃逸路径应按未找到处理");

  const backslash = await jsonReq(app, "/api/d1/db-1/restore", "POST", { filename: "..\\secret.json" });
  assert.equal(backslash.status, 404);
});

test("R2 diff/run validate required inputs before touching the filesystem or Cloudflare", async () => {
  const app = newApp();
  const diff = await jsonReq(app, "/api/sync/r2/diff", "POST", { local_dir: "", bucket: "" });
  assert.equal(diff.status, 400);
  const missingDir = await jsonReq(app, "/api/sync/r2/diff", "POST", { local_dir: path.join(tmpRoot, "no-such-dir"), bucket: "b" });
  assert.equal(missingDir.status, 400);
  const run = await jsonReq(app, "/api/sync/r2/run", "POST", { direction: "push" });
  assert.equal(run.status, 400);
});

test("data dirs resolve under CF_COCKPIT_HOME instead of process cwd", async () => {
  assert.equal(path.dirname(store.DATA_DIR), tmpRoot);
  assert.equal(path.dirname(store.BACKUP_DIR), tmpRoot);
  assert.ok(store.PROJECT_ROOT.endsWith("202611_cf_cockpit"), "项目根应与运行 cwd 无关");
});

test("restore statements differ by mode: merge upserts only, replace clears tables first", () => {
  const snap = {
    items: Array.from({ length: 120 }, (_, i) => ({ id: i, data: { v: i } })),
    tags: [{ id: 1, name: "a" }],
  };
  const merge = buildRestoreStatements(snap, ["items", "tags"], "merge");
  assert.ok(merge.every((s) => /^INSERT OR REPLACE/.test(s.sql)), "merge 模式不得包含 DELETE");
  assert.equal(merge.length, 4, "120 行按 50 分批 = 3 批 + tags 1 批");
  assert.deepEqual(merge.map((s) => s.rows), [50, 50, 20, 1]);
  assert.equal(merge[0].table, "items");
  assert.equal(merge[0].params.length, 100, "每行 2 列 × 50 行");

  const replace = buildRestoreStatements(snap, ["items", "tags"], "replace");
  assert.equal(replace.length, 6, "replace 每表先 DELETE");
  assert.equal(replace[0].sql, 'DELETE FROM "items"');
  assert.equal(replace[0].rows, 0);
  assert.match(replace[1].sql, /^INSERT OR REPLACE INTO "items"/);
  assert.equal(replace.reduce((acc, s) => acc + s.rows, 0), 121, "行数合计与快照一致");
  assert.equal(merge[0].params[0], 0);
  assert.equal(merge[0].params[1], JSON.stringify({ v: 0 }), "对象列应序列化为 JSON 字符串");
});

test("restore endpoint rejects unknown mode before any Cloudflare call", async () => {
  fs.mkdirSync(store.BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(store.BACKUP_DIR, "snap.json"), JSON.stringify({ tables: { a: [] } }), "utf-8");
  const app = newApp();
  const bad = await jsonReq(app, "/api/d1/db/restore", "POST", { filename: "snap.json", mode: "drop-all" });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error as string, /未知的恢复模式/);
});
