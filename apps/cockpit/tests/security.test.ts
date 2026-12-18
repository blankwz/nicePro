import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 与 store-sync.test 相同隔离策略：先设 CF_COCKPIT_HOME 再导入带持久化副作用的模块。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cf-cockpit-sec-"));
process.env.CF_COCKPIT_HOME = tmpRoot;
process.chdir(tmpRoot);

const { isLocalOrigin, validateDeployMessage, isSafeIdentifier, safeJoinLocalPath, r2ProxyHeaders } =
  await import("../src/security.js");
const { registerVersionRoutes } = await import("../src/versions.js");
const { registerSyncRoutes } = await import("../src/sync.js");
const { registerAiBridgeRoutes } = await import("../src/ai-bridge.js");
const { Hono } = await import("hono");

test("isLocalOrigin requires exact service port and http scheme", () => {
  assert.ok(isLocalOrigin("http://127.0.0.1:8788", 8788));
  assert.ok(isLocalOrigin("http://localhost:8788/path", 8788));
  assert.ok(!isLocalOrigin("http://127.0.0.1:3000", 8788), "本机其他端口必须拒绝");
  assert.ok(!isLocalOrigin("http://localhost/", 8788), "缺省端口(80)必须拒绝");
  assert.ok(!isLocalOrigin("https://127.0.0.1:8788", 8788), "https 必须拒绝");
  assert.ok(!isLocalOrigin("http://evil.com:8788", 8788));
  assert.ok(!isLocalOrigin("not a url"));
});

test("deploy message whitelist blocks every shell metacharacter injection payload", () => {
  for (const evil of [
    "ok & calc",
    "ok | calc",
    'x" & calc & "',
    "a<b>c",
    "back`tick",
    "%PATH%",
    "^caret",
    "!delayed",
    "'quote'",
    "semi;colon ok", // 分号允许（无 shell 语义于 cmd 参数位），但连续注入组合必须挡住
  ]) {
    if (/[&|<>"`%^!']/.test(evil)) assert.throws(() => validateDeployMessage(evil), undefined, `应拒绝：${evil}`);
  }
  assert.equal(validateDeployMessage("  修复登录页缓存问题 v1.2 (紧急) "), "修复登录页缓存问题 v1.2 (紧急)");
  assert.equal(validateDeployMessage(""), "");
  assert.equal(validateDeployMessage("x".repeat(500)).length, 200, "长度必须截断到 200");
});

test("identifiers entering wrangler command lines are strictly validated", () => {
  assert.ok(isSafeIdentifier("hamster-nest-db"));
  assert.ok(isSafeIdentifier("w_1"));
  assert.ok(!isSafeIdentifier('x" & calc & "'));
  assert.ok(!isSafeIdentifier("has space"));
  assert.ok(!isSafeIdentifier("中文名"));
  assert.ok(!isSafeIdentifier(""));
});

test("R2 pull path containment blocks traversal keys", () => {
  const root = path.join(tmpRoot, "pull-root");
  fs.mkdirSync(root, { recursive: true });
  assert.equal(safeJoinLocalPath(root, "files/a.png"), path.resolve(root, "files/a.png"));
  assert.equal(safeJoinLocalPath(root, "a/../b.txt"), path.resolve(root, "b.txt"), "目录内回环应允许");
  assert.equal(safeJoinLocalPath(root, "../../evil.bat"), null);
  assert.equal(safeJoinLocalPath(root, "files/../../evil.bat"), null);
  assert.equal(safeJoinLocalPath(root, "..\\evil.bat"), null, "Windows 反斜杠穿越必须拒绝");
  assert.equal(safeJoinLocalPath(root, ""), path.resolve(root), "空 key 落在根本身，不逃逸");
});

test("R2 proxy headers force attachment + CSP for active content, inline only for raster images", () => {
  const html = r2ProxyHeaders("text/html; charset=utf-8");
  assert.equal(html.get("Content-Disposition"), "attachment");
  assert.match(html.get("Content-Security-Policy") || "", /default-src 'none'/);
  assert.equal(html.get("X-Content-Type-Options"), "nosniff");
  const svg = r2ProxyHeaders("image/svg+xml");
  assert.equal(svg.get("Content-Disposition"), "attachment", "SVG 可携脚本，必须附件化");
  const png = r2ProxyHeaders("image/png");
  assert.equal(png.get("Content-Disposition"), null, "位图内联供 <img> 预览");
});

test("deploy stream endpoint refuses missing token and unsafe message before spawning anything", async () => {
  const app = new Hono();
  registerVersionRoutes(app);

  const noToken = await app.request("/api/workers/w/deploy/stream?dir=C%3A%2FWindows");
  assert.equal(noToken.status, 403, "无令牌的跨站触发必须被拒");

  const { token } = await (await app.request("/api/sse-token")).json();
  const forged = await app.request(`/api/workers/w/deploy/stream?dir=${encodeURIComponent(tmpRoot)}&token=guess`);
  assert.equal(forged.status, 403, "伪造令牌必须被拒");

  const inject = await app.request(
    `/api/workers/w/deploy/stream?dir=${encodeURIComponent(tmpRoot)}&message=${encodeURIComponent("x & calc")}&token=${token}`
  );
  assert.equal(inject.status, 400, "注入载荷必须在 spawn 前被消息白名单拦截");
  const body = await inject.json();
  assert.match(body.error, /不允许的字符/);
});

test("project import and manual save reject command-line identifier payloads", async () => {
  fs.writeFileSync(path.join("data", "projects.json"), "[]", "utf-8");
  const app = new Hono();
  registerAiBridgeRoutes(app);
  registerSyncRoutes(app);

  const evilImport = await app.request("/api/projects/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Evil", worker_name: "w", d1_name: 'x" & calc & "' }),
  });
  assert.equal(evilImport.status, 400);
  assert.match((await evilImport.json()).error, /d1_name/);

  const evilSave = await app.request("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ok Name", worker_name: "a&calc" }),
  });
  assert.equal(evilSave.status, 400);
  assert.match((await evilSave.json()).error, /worker_name/);
});
