#!/usr/bin/env node
/**
 * CF Cockpit Stdio MCP Server（零外部依赖）
 * 供 bgControl、Antigravity、Claude Desktop、Cursor 等直接调用：
 * - cf_list_projects: 列出全部已接入项目
 * - cf_connect_bgcontrol: 一键接入本地 bgControl SQLite 数据源
 * - cf_studio_query: 查询项目的声明式数据看板或只读 SQL（支持本地 SQLite 与云端 D1）
 * - cf_project_patrol: 执行云端 Worker + 本地 SQLite 健康巡检并返回结构化告警（适合接微信/通知推送）
 * - cf_backup_d1: 一键全量备份项目 D1（可选同步到 R2）
 * - cf_sync_r2: 执行 R2 差异对比或双向增量同步
 * - cf_deploy_project: 一键发布项目 Worker
 */
import readline from "node:readline";

const BASE = (process.env.CF_COCKPIT_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");

async function callCockpit(method, apiPath, body) {
  const res = await fetch(`${BASE}${apiPath}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

const TOOLS = [
  {
    name: "cf_list_projects",
    description: "列出 CF Cockpit 中已绑定的所有项目（含 Worker / D1 / R2 / 本地 SQLite 配置）。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cf_connect_nicepro",
    description: "一键自动扫描本地 nicePro 工作区（applications/* 与 deploy/*），将全部应用包接入 CF Cockpit 数据看板。",
    inputSchema: {
      type: "object",
      properties: {
        repo_dir: { type: "string", description: "nicePro 仓库目录，默认 G:\\AICODE\\202611_nicePro" },
        base_url: { type: "string", description: "可选：覆盖 nicePro HTTP 服务地址（如 http://127.0.0.1:18889）" },
      },
    },
  },
  {
    name: "cf_nicepro_status",
    description: "实时探测指定项目关联的 nicePro 服务 /health 与 /ready 状态及当前数据库引擎。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "项目 ID，如 prompts-vault、inventory 或 hamster-nest" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "cf_studio_query",
    description: "查询项目的 Data Studio 声明式视图、按表分页浏览或执行只读 SQL（统一支持 nicePro HTTP / SQLite / PostgreSQL / libSQL / Cloudflare D1，敏感字段自动脱敏）。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "项目 ID，如 prompts-vault、inventory 或 hamster-nest" },
        source_id: { type: "string", description: "数据源 ID（可选，如 sqlite:local、profile:pg-nas、d1:<uuid>）" },
        table: { type: "string", description: "直接按表分页浏览的表名（可选，SQL 引擎支持）" },
        view_id: { type: "string", description: "视图 ID（可选）" },
        source: { type: "string", enum: ["nicepro_http", "sqlite", "postgres", "libsql", "d1"], description: "数据源类型（可选）" },
        sql: { type: "string", description: "只读 SELECT 查询（sqlite/postgres/libsql/d1）" },
        endpoint: { type: "string", description: "nicePro HTTP 接口路径（nicepro_http，如 /api/prompts）" },
        search: { type: "string", description: "可选关键词过滤" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "cf_project_patrol",
    description: "对指定项目执行自动健康巡检（Cloudflare Worker 24h 错误率 + 本地 SQLite 待处理工单/失败任务），返回结构化告警摘要。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "项目 ID" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "cf_backup_d1",
    description: "对指定项目的 D1 数据库执行全量分页备份到本地 backups/（若项目绑定了 R2 桶可自动同步上传）。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "项目 ID" },
        upload_r2: { type: "boolean", description: "是否同步上传到项目绑定的 R2 桶（默认 true）" },
      },
      required: ["project_id"],
    },
  },
  {
    name: "cf_sync_r2",
    description: "对指定项目执行本地目录与 R2 存储桶的差异对比或增量同步。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "项目 ID" },
        mode: { type: "string", enum: ["diff", "push", "pull"], description: "diff=仅对比, push=本地上传到R2, pull=R2拉取到本地" },
      },
      required: ["project_id", "mode"],
    },
  },
  {
    name: "cf_deploy_project",
    description: "一键部署指定项目的 Cloudflare Worker 上线。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "项目 ID" },
        message: { type: "string", description: "本次发版说明" },
        migrate: { type: "boolean", description: "是否在部署前先执行 D1 远程迁移" },
      },
      required: ["project_id"],
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "cf_list_projects":
      return callCockpit("GET", "/api/projects");
    case "cf_connect_nicepro":
      return callCockpit("POST", "/api/projects/connect-nicepro", args);
    case "cf_nicepro_status":
      return callCockpit("GET", `/api/projects/${encodeURIComponent(args.project_id)}/nicepro/status`);
    case "cf_studio_query":
      return callCockpit("POST", `/api/projects/${encodeURIComponent(args.project_id)}/studio/query`, {
        source_id: args.source_id,
        table: args.table,
        view_id: args.view_id,
        source: args.source,
        sql: args.sql,
        endpoint: args.endpoint,
        search: args.search,
      });
    case "cf_project_patrol":
      return callCockpit("POST", `/api/projects/${encodeURIComponent(args.project_id)}/patrol`, {});
    case "cf_backup_d1": {
      const { projects } = await callCockpit("GET", "/api/projects");
      const p = projects.find((x) => x.id === args.project_id);
      if (!p || !p.d1_id) throw new Error(`项目 ${args.project_id} 未绑定 D1`);
      return callCockpit("POST", `/api/d1/${encodeURIComponent(p.d1_id)}/backup`, {
        name: p.d1_name || p.id,
        r2_bucket: args.upload_r2 === false ? "" : p.r2_bucket || "",
      });
    }
    case "cf_sync_r2": {
      const { projects } = await callCockpit("GET", "/api/projects");
      const p = projects.find((x) => x.id === args.project_id);
      if (!p || !p.r2_bucket || !p.local_files_dir) {
        throw new Error(`项目 ${args.project_id} 未配置本地目录或 R2 存储桶`);
      }
      if (args.mode === "diff") {
        return callCockpit("POST", "/api/sync/r2/diff", {
          local_dir: p.local_files_dir,
          bucket: p.r2_bucket,
          prefix: p.r2_prefix || "",
        });
      }
      return callCockpit("POST", "/api/sync/r2/run", {
        local_dir: p.local_files_dir,
        bucket: p.r2_bucket,
        prefix: p.r2_prefix || "",
        direction: args.mode,
      });
    }
    case "cf_deploy_project":
      return callCockpit("POST", `/api/projects/${encodeURIComponent(args.project_id)}/deploy`, {
        message: args.message || "",
        migrate: Boolean(args.migrate),
      });
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (method === "notifications/initialized") return;
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "cf-cockpit", version: "1.2.0" },
        },
      });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const out = await handleToolCall(params?.name, params?.arguments || {});
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      });
      return;
    }
    if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        },
      });
    }
  }
});
