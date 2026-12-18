import type { Hono } from "hono";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { cfFetch } from "./cf.js";
import { isSafeIdentifier, resolveLocalWrangler, validateDeployMessage } from "./security.js";
import {
  type ProjectProfile,
  appendSyncHistory,
  getProjectById,
  loadProjects,
  loadSyncHistory,
  saveProjects,
} from "./store.js";

const execFileAsync = promisify(execFile);

const MANIFEST_EXAMPLE = {
  id: "my-cf-project",
  name: "项目中文名",
  description: "一句话说明这个项目做什么",
  worker_name: "wrangler.jsonc 里的 name",
  d1_id: "D1 database_id (UUID)",
  d1_name: "D1 database_name",
  r2_bucket: "R2 bucket_name（没有可留空）",
  r2_prefix: "常用前缀如 files（没有可留空）",
  local_worker_dir: "G:\\path\\to\\worker（含 wrangler.jsonc 的绝对路径）",
  local_files_dir: "G:\\path\\to\\local\\files（可选）",
  custom_domain: "https://app.example.com",
  schema_docs: {
    architecture_summary: "用 2-3 句大白话给非代码维护者解释：这个项目怎么用 Worker / D1 / R2 的",
    deploy_notes: "发版前必须注意的事项（如：改前端要清缓存、改表要先迁移）",
    tables: {
      table_a: {
        label: "表中文名",
        description: "这张表存什么业务数据、关键字段含义",
        json_columns: ["data"],
      },
    },
    r2_prefixes: {
      "files/": "这个目录下存什么文件",
    },
    saved_queries: [
      {
        label: "查看最近 20 条记录",
        sql: "SELECT * FROM table_a ORDER BY created_at DESC LIMIT 20;",
      },
    ],
  },
};

function buildAiOnboardingPrompt(origin: string): string {
  return `# 任务：将当前 Cloudflare 项目接入本地 CF Cockpit 运维台

请你分析当前项目仓库的 \`wrangler.jsonc\` / \`wrangler.toml\`、D1 SQL 迁移文件、后端路由和存储逻辑，生成一份**完整且对人类可读的项目清单 JSON**（包含所有表与 R2 目录的中文用途说明，方便我无需读代码就能看懂云端数据）。

## 1. JSON 格式规范（示例）
\`\`\`json
${JSON.stringify(MANIFEST_EXAMPLE, null, 2)}
\`\`\`

## 2. 两种注册方式（二选一）
注册前请确认 \`custom_domain\`：填写用户实际访问的完整 HTTPS 地址，可为自定义域名或已启用的 workers.dev 地址。请从项目路由配置、部署输出或 Cloudflare API 核实，不要只靠 Worker 名称猜地址。若未找到可以留空，Cockpit 会自动发现 Cloudflare 自定义域名与启用的 workers.dev 地址。\n
- **方式 A（推荐，直接 HTTP 推送）**：
  \`\`\`bash
  curl -X POST ${origin}/api/projects/import \\
    -H "Content-Type: application/json" \\
    -d '<把生成的 JSON 放这里>'
  \`\`\`
- **方式 B（输出给我手动导入）**：把完整 JSON 输出给我，我在 CF Cockpit「项目空间 → AI 导入 JSON」粘贴即可。

## 3. 注册完成后，你可以这样替我运维与发布
- 查看项目总览状态：\`GET ${origin}/api/projects/<project_id>/status\`
- **一键发布上线**：\`POST ${origin}/api/projects/<project_id>/deploy\`，body：\`{"message": "本次改动说明", "migrate": false}\`（有新 SQL 迁移时 \`migrate: true\`）
- 或用 CLI 发布：\`node G:\\AICODE\\202611_cf_cockpit\\bin\\cf-cockpit.mjs deploy <project_id> -m "改动说明"\`
- 备份 D1：\`POST ${origin}/api/d1/<d1_id>/backup\`
- 查历史错误日志：\`GET ${origin}/api/logs/history?worker=<worker_name>&only_errors=1\``;
}

function normalizeProjectInput(raw: Record<string, unknown>): ProjectProfile {
  const name = String(raw.name || "").trim();
  if (!name) throw new Error("缺少必填字段 name");
  const id =
    String(raw.id || "").trim() ||
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
    `proj-${Date.now().toString(36)}`;
  const profile: ProjectProfile = {
    id,
    name,
    description: String(raw.description || ""),
    worker_name: String(raw.worker_name || "").trim(),
    d1_id: String(raw.d1_id || "").trim(),
    d1_name: String(raw.d1_name || "").trim(),
    r2_bucket: String(raw.r2_bucket || "").trim(),
    r2_prefix: String(raw.r2_prefix || "").trim(),
    local_worker_dir: String(raw.local_worker_dir || "").trim(),
    local_files_dir: String(raw.local_files_dir || "").trim(),
    custom_domain: String(raw.custom_domain || "").trim(),
    schema_docs:
      typeof raw.schema_docs === "object" && raw.schema_docs !== null
        ? (raw.schema_docs as ProjectProfile["schema_docs"])
        : undefined,
    updated_at: new Date().toISOString(),
  };
  // 会进入 wrangler 命令行的资源名必须是严格标识符，从入口就拒绝注入载荷。
  for (const field of ["worker_name", "d1_name", "r2_bucket"] as const) {
    const value = profile[field];
    if (value && !isSafeIdentifier(value)) {
      throw new Error(`${field}「${value}」不合法：仅允许字母、数字、- 和 _（该值会进入部署命令行）`);
    }
  }
  return profile;
}

async function runWranglerCmd(cwd: string, wranglerArgs: string[]): Promise<{
  ok: boolean;
  exit_code: number;
  output: string;
}> {
  // 优先直接以 node 运行项目本地 wrangler JS 入口（不经过任何 shell）；
  // 回退 npx 时调用方必须保证参数已过白名单（见 security.ts）。
  const localWrangler = resolveLocalWrangler(cwd);
  let file: string;
  let args: string[];
  if (localWrangler) {
    file = process.execPath;
    args = [localWrangler, ...wranglerArgs];
  } else if (process.platform === "win32") {
    file = "cmd.exe";
    args = ["/c", "npx", ...wranglerArgs];
  } else {
    file = "npx";
    args = [...wranglerArgs];
  }
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd,
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, exit_code: 0, output: `${stdout}\n${stderr}`.trim() };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      exit_code: typeof e.code === "number" ? e.code : 1,
      output: `${e.stdout || ""}\n${e.stderr || ""}\n${e.message || ""}`.trim(),
    };
  }
}

export function registerAiBridgeRoutes(app: Hono): void {
  /* ---- AI 规范、提示词与清单导入导出 ---- */
  app.get("/api/ai/schema", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      ok: true,
      base_url: origin,
      endpoints: {
        import_project: `POST ${origin}/api/projects/import`,
        export_project: `GET ${origin}/api/projects/:id/export`,
        project_status: `GET ${origin}/api/projects/:id/status`,
        project_domains: `GET ${origin}/api/projects/:id/domains`,
        deploy_project: `POST ${origin}/api/projects/:id/deploy`,
        list_projects: `GET ${origin}/api/projects`,
        query_logs: `GET ${origin}/api/logs/history?worker=:name&only_errors=1`,
      },
      example_manifest: MANIFEST_EXAMPLE,
    });
  });

  app.get("/api/ai/prompt", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({ ok: true, prompt: buildAiOnboardingPrompt(origin) });
  });

  app.post("/api/projects/import", async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ ok: false, error: "请求体必须是合法 JSON 对象或数组" }, 400);
    }
    const itemsRaw: Array<Record<string, unknown>> = Array.isArray(body)
      ? body
      : Array.isArray((body as { projects?: unknown }).projects)
      ? ((body as { projects: Array<Record<string, unknown>> }).projects)
      : [body as Record<string, unknown>];

    const list = loadProjects();
    const imported: ProjectProfile[] = [];
    for (const [index, raw] of itemsRaw.entries()) {
      let profile: ProjectProfile;
      try {
        profile = normalizeProjectInput(raw);
      } catch (e) {
        return c.json({ ok: false, error: `清单第 ${index + 1} 项被拒绝：${(e as Error).message}` }, 400);
      }
      const idx = list.findIndex((p) => p.id === profile.id);
      if (idx >= 0) {
        if (!Object.hasOwn(raw, "custom_domain")) profile.custom_domain = list[idx].custom_domain;
        // 保留旧 schema_docs（若新 JSON 未带）
        if (!profile.schema_docs && list[idx].schema_docs) {
          profile.schema_docs = list[idx].schema_docs;
        }
        list[idx] = profile;
      } else {
        list.push(profile);
      }
      imported.push(profile);
    }
    saveProjects(list);
    return c.json({ ok: true, count: imported.length, projects: imported });
  });

  app.get("/api/projects/:id/export", (c) => {
    const proj = getProjectById(c.req.param("id"));
    if (!proj) return c.json({ ok: false, error: "项目不存在" }, 404);
    return new Response(JSON.stringify(proj, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="cf-project-${proj.id}.json"`,
      },
    });
  });

  /* ---- AI & 人类共用的单项目综合状态接口 ---- */
  app.get("/api/projects/:id/status", async (c) => {
    const proj = getProjectById(c.req.param("id"));
    if (!proj) return c.json({ ok: false, error: "项目不存在" }, 404);

    let latestVersion: unknown = null;
    if (proj.worker_name) {
      const dep = await cfFetch<{ deployments?: Array<Record<string, unknown>> }>(
        `/accounts/{account_id}/workers/scripts/${encodeURIComponent(proj.worker_name)}/deployments`
      ).catch(() => null);
      latestVersion = dep?.deployments?.[0] || null;
    }

    let tableCount = 0;
    if (proj.d1_id) {
      const t = await cfFetch<Array<{ results?: unknown[] }>>(
        `/accounts/{account_id}/d1/database/${encodeURIComponent(proj.d1_id)}/query`,
        {
          method: "POST",
          body: JSON.stringify({
            sql: "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
          }),
        }
      ).catch(() => null);
      tableCount = t?.[0]?.results?.length || 0;
    }

    const recentOps = loadSyncHistory()
      .filter((h) => h.target === proj.worker_name || h.target === proj.d1_name || h.target.startsWith(proj.r2_bucket || "__none__"))
      .slice(0, 5);

    return c.json({
      ok: true,
      project: proj,
      latest_deployment: latestVersion,
      d1_table_count: tableCount,
      recent_ops: recentOps,
    });
  });

  /* ---- AI 同步 HTTP 一键发布接口（支持可选先执行 D1 迁移） ---- */
  app.post("/api/projects/:id/deploy", async (c) => {
    const t0 = Date.now();
    const proj = getProjectById(c.req.param("id"));
    if (!proj) return c.json({ ok: false, error: "项目不存在" }, 404);
    if (!proj.local_worker_dir || !fs.existsSync(proj.local_worker_dir)) {
      return c.json(
        { ok: false, error: `项目未配置有效的 local_worker_dir：${proj.local_worker_dir || "(空)"}` },
        400
      );
    }

    const body = await c.req
      .json<{ message?: string; migrate?: boolean }>()
      .catch((): { message?: string; migrate?: boolean } => ({}));
    let message = "";
    try {
      message = validateDeployMessage(String(body.message || ""));
    } catch (e) {
      return c.json({ ok: false, error: (e as Error).message }, 400);
    }
    const steps: Array<{ step: string; ok: boolean; output: string }> = [];

    if (body.migrate && proj.d1_name) {
      if (!isSafeIdentifier(proj.d1_name)) {
        return c.json(
          { ok: false, error: `项目 d1_name「${proj.d1_name}」不合法（会进入迁移命令行），请先在项目配置中修正` },
          400
        );
      }
      const mig = await runWranglerCmd(proj.local_worker_dir, [
        "d1",
        "migrations",
        "apply",
        proj.d1_name,
        "--remote",
      ]);
      steps.push({ step: "d1_migrate", ok: mig.ok, output: mig.output.slice(-2000) });
      if (!mig.ok) {
        const rec = appendSyncHistory({
          kind: "worker_deploy",
          target: proj.worker_name || proj.id,
          status: "error",
          summary: `AI 发布中止：D1 迁移失败 (exit ${mig.exit_code})`,
          duration_ms: Date.now() - t0,
        });
        return c.json({ ok: false, steps, record: rec }, 500);
      }
    }

    const deployArgs = ["deploy"];
    if (message) deployArgs.push("--message", message);
    const dep = await runWranglerCmd(proj.local_worker_dir, deployArgs);
    steps.push({ step: "wrangler_deploy", ok: dep.ok, output: dep.output.slice(-3000) });

    const rec = appendSyncHistory({
      kind: "worker_deploy",
      target: proj.worker_name || proj.id,
      status: dep.ok ? "ok" : "error",
      summary: dep.ok
        ? `AI/HTTP 发布成功${message ? `（${message}）` : ""}`
        : `AI/HTTP 发布失败 (exit ${dep.exit_code})`,
      detail: { project_id: proj.id, migrate: Boolean(body.migrate) },
      duration_ms: Date.now() - t0,
    });

    return c.json(
      {
        ok: dep.ok,
        project_id: proj.id,
        duration_ms: Date.now() - t0,
        steps,
        record: rec,
      },
      dep.ok ? 200 : 500
    );
  });
}
