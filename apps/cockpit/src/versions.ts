import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { cfFetch } from "./cf.js";
import { SSE_TOKEN, resolveLocalWrangler, validateDeployMessage } from "./security.js";
import { appendSyncHistory } from "./store.js";

export function registerVersionRoutes(app: Hono): void {
  // SSE 部署端点的会话令牌：同源页面读取后拼入 EventSource URL，跨站页面无法读取本响应。
  app.get("/api/sse-token", (c) => c.json({ ok: true, token: SSE_TOKEN }));

  app.get("/api/workers", async (c) => {
    const list = await cfFetch<Array<Record<string, unknown>>>(
      "/accounts/{account_id}/workers/scripts"
    );
    const workers = (Array.isArray(list) ? list : []).map((w) => ({
      id: w.id,
      created_on: w.created_on,
      modified_on: w.modified_on,
      usage_model: w.usage_model,
      compatibility_date: w.compatibility_date,
      etag: w.etag,
    }));
    return c.json({ ok: true, workers });
  });

  app.get("/api/workers/:name/versions", async (c) => {
    const name = encodeURIComponent(c.req.param("name"));
    const [versionsRes, deployRes] = await Promise.all([
      cfFetch<{ items?: Array<Record<string, unknown>> }>(
        `/accounts/{account_id}/workers/scripts/${name}/versions?per_page=20`
      ),
      cfFetch<{ deployments?: Array<Record<string, unknown>> }>(
        `/accounts/{account_id}/workers/scripts/${name}/deployments`
      ),
    ]);
    return c.json({
      ok: true,
      versions: versionsRes?.items || [],
      deployments: deployRes?.deployments || [],
    });
  });

  // 支持全量回滚（100%）与灰度切流（多版本百分比分配）
  app.post("/api/workers/:name/rollback", async (c) => {
    const t0 = Date.now();
    const rawName = c.req.param("name");
    const name = encodeURIComponent(rawName);
    const body = await c.req
      .json<{
        version_id?: string;
        versions?: Array<{ version_id: string; percentage: number }>;
        message?: string;
      }>()
      .catch(
        (): {
          version_id?: string;
          versions?: Array<{ version_id: string; percentage: number }>;
          message?: string;
        } => ({})
      );

    let split = body.versions;
    if (!Array.isArray(split) || !split.length) {
      const vid = String(body.version_id || "").trim();
      if (!vid) return c.json({ ok: false, error: "缺少 version_id 或 versions" }, 400);
      split = [{ version_id: vid, percentage: 100 }];
    }
    const sum = split.reduce((a, b) => a + Number(b.percentage || 0), 0);
    if (sum !== 100) return c.json({ ok: false, error: `百分比总和必须为 100（当前 ${sum}）` }, 400);

    const result = await cfFetch(`/accounts/{account_id}/workers/scripts/${name}/deployments`, {
      method: "POST",
      body: JSON.stringify({
        strategy: "percentage",
        versions: split,
        annotations: {
          "workers/message":
            body.message ||
            (split.length === 1
              ? `Rollback to ${split[0].version_id.slice(0, 8)} via cf-cockpit`
              : `Gradual rollout via cf-cockpit`),
        },
      }),
    });

    appendSyncHistory({
      kind: "worker_rollback",
      target: rawName,
      status: "ok",
      summary:
        split.length === 1
          ? `回滚至版本 ${split[0].version_id.slice(0, 10)}`
          : `灰度切流：${split.map((s) => `${s.version_id.slice(0, 8)}(${s.percentage}%)`).join(" / ")}`,
      duration_ms: Date.now() - t0,
    });
    return c.json({ ok: true, deployment: result });
  });

  /* ---- Secrets 管理 ---- */
  app.get("/api/workers/:name/secrets", async (c) => {
    const name = encodeURIComponent(c.req.param("name"));
    const list = await cfFetch<Array<{ name: string; type: string }>>(
      `/accounts/{account_id}/workers/scripts/${name}/secrets`
    );
    return c.json({ ok: true, secrets: Array.isArray(list) ? list : [] });
  });

  app.put("/api/workers/:name/secrets", async (c) => {
    const name = encodeURIComponent(c.req.param("name"));
    const body = await c.req
      .json<{ name?: string; text?: string }>()
      .catch((): { name?: string; text?: string } => ({}));
    const secName = String(body.name || "").trim();
    const secVal = String(body.text ?? "");
    if (!secName || !secVal) return c.json({ ok: false, error: "Secret 名称与值不能为空" }, 400);
    await cfFetch(`/accounts/{account_id}/workers/scripts/${name}/secrets`, {
      method: "PUT",
      body: JSON.stringify({ name: secName, text: secVal, type: "secret_text" }),
    });
    return c.json({ ok: true, name: secName });
  });

  app.delete("/api/workers/:name/secrets/:secret", async (c) => {
    const name = encodeURIComponent(c.req.param("name"));
    const sec = encodeURIComponent(c.req.param("secret"));
    await cfFetch(`/accounts/{account_id}/workers/scripts/${name}/secrets/${sec}`, {
      method: "DELETE",
    });
    return c.json({ ok: true });
  });

  /* ---- 网页一键部署（SSE 流式输出 wrangler deploy） ---- */
  app.get("/api/workers/:name/deploy/stream", async (c) => {
    const workerName = c.req.param("name");
    const sp = new URL(c.req.url).searchParams;
    // 部署是有副作用的操作，而 EventSource 无法携带 Origin 校验所需的可靠凭据：
    // 强制一次性令牌（同源页面经 /api/sse-token 获取），跨站 <img>/EventSource 拿不到令牌。
    if (sp.get("token") !== SSE_TOKEN) {
      return c.json({ ok: false, error: "缺少或无效的部署令牌，请刷新页面后重试" }, 403);
    }
    const workerDir = (sp.get("dir") || "").trim();
    let message = "";
    try {
      message = validateDeployMessage(sp.get("message") || "");
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message }, 400);
    }
    if (!workerDir || !fs.existsSync(workerDir)) {
      return c.json({ ok: false, error: `本地 Worker 目录不存在：${workerDir}` }, 400);
    }

    return streamSSE(c, async (stream) => {
      const t0 = Date.now();
      // 优先用项目本地安装的 wrangler JS 入口直跑 node，完全不经过 cmd.exe；
      // 回退 npx 时，message 已被白名单校验（无 shell 元字符），注入不可达。
      const wranglerArgs = ["deploy"];
      if (message) wranglerArgs.push("--message", message);
      let file: string;
      let args: string[];
      const localWrangler = resolveLocalWrangler(workerDir);
      if (localWrangler) {
        file = process.execPath;
        args = [localWrangler, ...wranglerArgs];
      } else if (process.platform === "win32") {
        file = "cmd.exe";
        args = ["/c", "npx", "wrangler", ...wranglerArgs];
      } else {
        file = "npx";
        args = ["wrangler", ...wranglerArgs];
      }

      await stream.writeSSE({
        event: "line",
        data: `$ (${workerDir}) ${file === process.execPath ? "wrangler" : "npx wrangler"} ${wranglerArgs.join(" ")}`,
      });

      const child = spawn(file, args, { cwd: workerDir });
      stream.onAbort(() => {
        try {
          // Windows 下仅杀 cmd.exe 会留下 wrangler 孙进程继续部署；整树终止。
          if (process.platform === "win32" && child.pid) {
            spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
          } else {
            child.kill();
          }
        } catch {}
      });

      const pushChunk = async (chunk: Buffer) => {
        for (const line of chunk.toString("utf-8").split(/\r?\n/)) {
          if (line.trim()) {
            await stream.writeSSE({ event: "line", data: line });
          }
        }
      };

      child.stdout.on("data", (d: Buffer) => {
        void pushChunk(d);
      });
      child.stderr.on("data", (d: Buffer) => {
        void pushChunk(d);
      });

      const exitCode = await new Promise<number>((resolve) => {
        child.on("close", (code) => resolve(code ?? 1));
        child.on("error", () => resolve(1));
      });

      appendSyncHistory({
        kind: "worker_deploy",
        target: workerName,
        status: exitCode === 0 ? "ok" : "error",
        summary:
          exitCode === 0
            ? `一键部署成功${message ? `（${message}）` : ""}`
            : `部署失败（exit ${exitCode}）`,
        detail: { worker_dir: workerDir },
        duration_ms: Date.now() - t0,
      });

      await stream.writeSSE({
        event: "done",
        data: JSON.stringify({ ok: exitCode === 0, exit_code: exitCode }),
      });
    });
  });
}
