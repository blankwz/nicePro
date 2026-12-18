import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import {
  cfFetch,
  cfGraphQL,
  cfRawFetch,
  clearCredsCache,
  getCredentials,
} from "./cf.js";
import { registerAiBridgeRoutes } from "./ai-bridge.js";
import { registerDataRoutes } from "./data.js";
import { registerLogRoutes } from "./logs.js";
import { encodeR2Key, registerSyncRoutes } from "./sync.js";
import { SSE_TOKEN, isLocalOrigin, r2ProxyHeaders } from "./security.js";
import { PROJECT_ROOT } from "./store.js";
import { registerVersionRoutes } from "./versions.js";
import { clearInsightCache, invalidateR2Summaries, registerInsightRoutes } from "./insights.js";
import { registerStudioRoutes } from "./studio.js";
import { closeAllStudioPools, invalidateStudioCaches } from "./studio-engines.js";

const app = new Hono();

let activePort = Number(process.env.PORT || "8788");

// 本地安全守卫：防 DNS Rebinding（Host 校验）与跨站写请求 CSRF（Origin/Referer 校验）。
// Origin 精确匹配本服务端口：本机其他端口的页面不再被当作可信来源。
app.use("/api/*", async (c, next) => {
  const host = (c.req.header("host") || "").split(":")[0].toLowerCase();
  if (host && host !== "127.0.0.1" && host !== "localhost") {
    return c.json({ ok: false, error: "仅允许本机回环 Host 访问" }, 403);
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method.toUpperCase())) {
    const origin = c.req.header("origin");
    const referer = c.req.header("referer");
    if (origin !== undefined && (origin === "null" || !isLocalOrigin(origin, activePort))) {
      return c.json({ ok: false, error: "拒绝跨站写请求（Origin 非本机）" }, 403);
    }
    if (!origin && referer && !isLocalOrigin(referer, activePort)) {
      return c.json({ ok: false, error: "拒绝跨站写请求（Referer 非本机）" }, 403);
    }
  }
  const t0 = performance.now();
  await next();
  const dur = Number((performance.now() - t0).toFixed(1));
  const res = c.res;
  if (!res) return;
  const contentType = res.headers.get("content-type") || "";
  const alreadyEncoded = res.headers.get("content-encoding");
  const acceptEncoding = c.req.header("accept-encoding") || "";

  // 仅对大于 1.5KB 的 JSON 响应启用轻量 gzip（流式 SSE 与大文件代理透传保持原样）
  if (
    !alreadyEncoded &&
    acceptEncoding.includes("gzip") &&
    contentType.includes("application/json")
  ) {
    const rawBuf = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    headers.set("Server-Timing", `app;dur=${dur}`);
    if (rawBuf.byteLength > 1500) {
      const zipped = gzipSync(rawBuf, { level: 6 });
      headers.set("Content-Encoding", "gzip");
      headers.set("Vary", "Accept-Encoding");
      headers.set("Content-Length", String(zipped.byteLength));
      c.res = new Response(zipped, { status: res.status, headers });
    } else {
      headers.set("Content-Length", String(rawBuf.byteLength));
      c.res = new Response(rawBuf, { status: res.status, headers });
    }
  } else {
    res.headers.set("Server-Timing", `app;dur=${dur}`);
  }
});

app.onError((err, c) => {
  return c.json({ ok: false, error: err.message || String(err) }, 500);
});

/* ==================== ACCOUNT ==================== */

app.get("/api/cockpit/health", (c) =>
  c.json({ ok: true, service: "nicepro-cockpit", port: activePort })
);

app.get("/api/account", async (c) => {
  const creds = await getCredentials();
  return c.json({
    ok: true,
    account_id: creds.accountId,
    account_name: creds.accountName,
    auth_source: creds.source,
    // 多账号时当前静默取第一个：把事实暴露给前端，避免误操作到错误账号而不知情。
    accounts_count: creds.accounts?.length || 1,
    accounts: (creds.accounts || []).map((a) => ({ id: a.id, name: a.name })),
  });
});

app.post("/api/account/refresh", async (c) => {
  clearCredsCache();
  clearInsightCache();
  invalidateStudioCaches();
  const creds = await getCredentials(true);
  return c.json({
    ok: true,
    account_id: creds.accountId,
    account_name: creds.accountName,
    auth_source: creds.source,
    accounts_count: creds.accounts?.length || 1,
    accounts: (creds.accounts || []).map((a) => ({ id: a.id, name: a.name })),
  });
});

/* ==================== R2 BUCKETS & OBJECTS ==================== */

app.get("/api/r2", async (c) => {
  const res = await cfFetch<{ buckets?: Array<Record<string, unknown>> }>(
    "/accounts/{account_id}/r2/buckets"
  );
  return c.json({ ok: true, buckets: res?.buckets || [] });
});

app.get("/api/r2/:bucket/objects", async (c) => {
  const bucket = encodeURIComponent(c.req.param("bucket"));
  const sp = new URL(c.req.url).searchParams;
  const qs = new URLSearchParams();
  if (sp.get("prefix")) qs.set("prefix", sp.get("prefix")!);
  if (sp.get("cursor")) qs.set("cursor", sp.get("cursor")!);
  qs.set("per_page", sp.get("per_page") || "100");

  const resp = await cfRawFetch(
    `/accounts/{account_id}/r2/buckets/${bucket}/objects?${qs.toString()}`
  );
  const json = (await resp.json()) as {
    success?: boolean;
    result?: Array<Record<string, unknown>>;
    result_info?: Record<string, unknown>;
    errors?: Array<{ message: string }>;
  };
  if (!resp.ok || json.success === false) {
    return c.json({ ok: false, error: json.errors?.[0]?.message || `HTTP ${resp.status}` }, 500);
  }
  return c.json({
    ok: true,
    objects: json.result || [],
    cursor: json.result_info?.cursor || null,
    is_truncated: Boolean(json.result_info?.is_truncated),
  });
});

app.get("/api/r2/:bucket/object", async (c) => {
  const bucket = encodeURIComponent(c.req.param("bucket"));
  const key = new URL(c.req.url).searchParams.get("key") || "";
  if (!key) return c.json({ ok: false, error: "缺少 key" }, 400);
  const resp = await cfRawFetch(
    `/accounts/{account_id}/r2/buckets/${bucket}/objects/${encodeR2Key(key)}`
  );
  if (!resp.ok) return c.json({ ok: false, error: `读取失败 HTTP ${resp.status}` }, resp.status as 404);
  // 桶内对象内容不可信：非白名单位图一律附件下载 + 严格 CSP，阻断存储型 XSS（<img> 预览不受影响）。
  return new Response(resp.body, {
    status: 200,
    headers: r2ProxyHeaders(resp.headers.get("content-type") || "application/octet-stream"),
  });
});

app.put("/api/r2/:bucket/object", async (c) => {
  const bucket = encodeURIComponent(c.req.param("bucket"));
  const key = new URL(c.req.url).searchParams.get("key") || "";
  if (!key) return c.json({ ok: false, error: "缺少 key" }, 400);
  const buf = await c.req.arrayBuffer();
  const resp = await cfRawFetch(
    `/accounts/{account_id}/r2/buckets/${bucket}/objects/${encodeR2Key(key)}`,
    {
      method: "PUT",
      headers: { "Content-Type": c.req.header("content-type") || "application/octet-stream" },
      body: buf,
    }
  );
  if (!resp.ok) return c.json({ ok: false, error: `上传失败 HTTP ${resp.status}` }, 500);
  invalidateR2Summaries();
  return c.json({ ok: true, key });
});

app.delete("/api/r2/:bucket/object", async (c) => {
  const bucket = encodeURIComponent(c.req.param("bucket"));
  const key = new URL(c.req.url).searchParams.get("key") || "";
  if (!key) return c.json({ ok: false, error: "缺少 key" }, 400);
  const resp = await cfRawFetch(
    `/accounts/{account_id}/r2/buckets/${bucket}/objects/${encodeR2Key(key)}`,
    { method: "DELETE" }
  );
  if (!resp.ok) return c.json({ ok: false, error: `删除失败 HTTP ${resp.status}` }, 500);
  invalidateR2Summaries();
  return c.json({ ok: true, key });
});

app.get("/api/r2/:bucket/usage", async (c) => {
  const bucket = c.req.param("bucket");
  const { accountId } = await getCredentials();
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const end = now.toISOString();
  try {
    const data = await cfGraphQL<{
      viewer?: {
        accounts?: Array<{
          operations?: Array<{ sum?: { requests?: number } }>;
          storage?: Array<{ max?: { payloadSize?: number; objectCount?: number } }>;
        }>;
      };
    }>(
      `query R2Usage($accountTag: String!, $startDate: Time!, $endDate: Time!, $bucketName: String) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            operations: r2OperationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }) {
              sum { requests }
            }
            storage: r2StorageAdaptiveGroups(limit: 10, filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }, orderBy: [datetime_DESC]) {
              max { payloadSize objectCount }
            }
          }
        }
      }`,
      { accountTag: accountId, startDate: start, endDate: end, bucketName: bucket }
    );
    const acc = data?.viewer?.accounts?.[0];
    const latest = acc?.storage?.[0]?.max || {};
    let totalReqs = 0;
    for (const op of acc?.operations || []) totalReqs += op.sum?.requests || 0;
    return c.json({
      ok: true,
      storage_bytes: latest.payloadSize || 0,
      object_count: latest.objectCount || 0,
      month_requests: totalReqs,
    });
  } catch (err) {
    return c.json({ ok: false, error: String(err) });
  }
});

/* ==================== REGISTER MODULES ==================== */
registerAiBridgeRoutes(app);
registerSyncRoutes(app);
registerDataRoutes(app);
registerVersionRoutes(app);
registerLogRoutes(app);
registerInsightRoutes(app);
registerStudioRoutes(app);

/* ==================== STATIC UI ==================== */
// 绝对路径定位 public/，与 data/ 一致地不依赖启动 cwd。
app.use("/*", serveStatic({ root: path.join(PROJECT_ROOT, "public") }));

export function openBrowserUrl(url: string): boolean {
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(url)) {
    return false;
  }
  try {
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true })
        : process.platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function probeRunningCockpit(port: number): Promise<boolean> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/cockpit/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!resp.ok) return false;
    const data = (await resp.json().catch(() => null)) as { ok?: boolean; service?: string } | null;
    return Boolean(data?.ok && data.service === "nicepro-cockpit");
  } catch {
    return false;
  }
}

export function startCockpitServer(
  options: { port?: number; open?: boolean; reuseRunning?: boolean } = {}
): Promise<{
  port: number;
  url: string;
  alreadyRunning: boolean;
  close: () => Promise<void>;
}> {
  const listenPort = options.port ?? activePort;
  const url = `http://127.0.0.1:${listenPort}`;
  activePort = listenPort;
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: listenPort });
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        if (options.reuseRunning !== false) {
          void probeRunningCockpit(listenPort).then((isCockpit) => {
            if (isCockpit) {
              console.log(`[nicepro/cockpit] 检测到本地工作台已在运行：${url}`);
              if (options.open) openBrowserUrl(url);
              resolve({
                port: listenPort,
                url,
                alreadyRunning: true,
                close: async () => {},
              });
            } else {
              reject(
                new Error(
                  `端口 ${listenPort} 已被其他进程占用，请改用 --port <其他端口> 启动（例如 pnpm nicepro cockpit --port 8789）`
                )
              );
            }
          });
          return;
        }
        reject(
          new Error(
            `端口 ${listenPort} 已被占用，请改用 --port <其他端口> 启动（例如 pnpm nicepro cockpit --port 8789）`
          )
        );
      } else {
        reject(err);
      }
    };
    server.once("error", onError);
    server.once("listening", () => {
      server.off("error", onError);
      console.log(`[nicepro/cockpit] 本地 Cloudflare & nicePro 运维工作台已启动：${url}`);
      if (options.open) openBrowserUrl(url);
      resolve({
        port: listenPort,
        url,
        alreadyRunning: false,
        close: () => {
          closeAllStudioPools();
          return new Promise<void>((res, rej) => {
            server.close((e) => (e ? rej(e) : res()));
          });
        },
      });
    });
  });
}

function isExecutedAsMain(): boolean {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedAsMain()) {
  const open = process.argv.includes("--open") || process.argv.includes("-o");
  startCockpitServer({ open }).catch((err) => {
    console.error(`[nicepro/cockpit] 启动失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
