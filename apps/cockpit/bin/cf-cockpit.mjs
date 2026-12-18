#!/usr/bin/env node
/**
 * CF Cockpit CLI —— 供人类与任意项目的 AI 通过命令行管理/发布 Cloudflare 项目
 *
 * 用法：
 *   node bin/cf-cockpit.mjs list
 *   node bin/cf-cockpit.mjs status <project_id>
 *   node bin/cf-cockpit.mjs deploy <project_id> [-m "发布说明"] [--migrate]
 *   node bin/cf-cockpit.mjs import <manifest.json>
 *   node bin/cf-cockpit.mjs backup <project_id>
 *   node bin/cf-cockpit.mjs logs <worker_name> [--errors]
 *   node bin/cf-cockpit.mjs prompt
 */
import fs from "node:fs";

const BASE = (process.env.CF_COCKPIT_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");

async function req(path, opts = {}) {
  const r = await fetch(`${BASE}${path}`, opts);
  const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || data.ok === false) {
    console.error(`[cf-cockpit] 错误: ${data.error || `HTTP ${r.status}`}`);
    if (data.steps) console.error(JSON.stringify(data.steps, null, 2));
    process.exit(1);
  }
  return data;
}

const [, , cmd, arg1, ...rest] = process.argv;

function getFlag(name) {
  const idx = rest.indexOf(name);
  return idx >= 0 ? rest[idx + 1] || "" : "";
}
function hasFlag(name) {
  return rest.includes(name);
}

async function main() {
  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(`CF Cockpit CLI (${BASE})
  list                                     列出全部已绑定项目
  status <project_id>                      查看项目线上版本、D1 表数与最近记录
  deploy <project_id> [-m "msg"] [--migrate] 一键部署上线（可选先跑 D1 迁移）
  import <manifest.json>                   从 JSON 文件导入/更新项目配置
  backup <project_id>                      备份项目关联的 D1 数据库
  logs <worker_name> [--errors]            查看本地归档日志
  prompt                                   输出给其他项目 AI 的标准接入提示词`);
    return;
  }

  if (cmd === "list") {
    const { projects } = await req("/api/projects");
    for (const p of projects) {
      console.log(`${p.id.padEnd(18)} | ${p.name} | worker=${p.worker_name || "-"} | d1=${p.d1_name || "-"} | r2=${p.r2_bucket || "-"}`);
    }
    return;
  }

  if (cmd === "status") {
    if (!arg1) throw new Error("需要 <project_id>");
    const d = await req(`/api/projects/${encodeURIComponent(arg1)}/status`);
    console.log(JSON.stringify(d, null, 2));
    return;
  }

  if (cmd === "deploy") {
    if (!arg1) throw new Error("需要 <project_id>");
    const message = getFlag("-m") || getFlag("--message");
    const migrate = hasFlag("--migrate");
    console.log(`[cf-cockpit] 正在部署 ${arg1}${migrate ? "（含 D1 迁移）" : ""}…`);
    const d = await req(`/api/projects/${encodeURIComponent(arg1)}/deploy`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, migrate }),
    });
    console.log(`[cf-cockpit] 发布成功（${d.duration_ms} ms）`);
    for (const s of d.steps || []) {
      console.log(`--- ${s.step} ---\n${s.output}`);
    }
    return;
  }

  if (cmd === "import") {
    if (!arg1 || !fs.existsSync(arg1)) throw new Error("请提供有效的 JSON 文件路径");
    const raw = fs.readFileSync(arg1, "utf-8");
    const d = await req("/api/projects/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: raw,
    });
    console.log(`[cf-cockpit] 成功导入 ${d.count} 个项目：${d.projects.map((p) => p.id).join(", ")}`);
    return;
  }

  if (cmd === "backup") {
    if (!arg1) throw new Error("需要 <project_id>");
    const { project } = await req(`/api/projects/${encodeURIComponent(arg1)}/status`);
    if (!project.d1_id) throw new Error("该项目未绑定 D1 数据库");
    const d = await req(`/api/d1/${encodeURIComponent(project.d1_id)}/backup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: project.d1_name || project.id, r2_bucket: project.r2_bucket || "" }),
    });
    console.log(`[cf-cockpit] 备份成功：${d.filename}${d.r2_key ? ` (R2: ${d.r2_key})` : ""}`);
    return;
  }

  if (cmd === "logs") {
    if (!arg1) throw new Error("需要 <worker_name>");
    const onlyErr = hasFlag("--errors") ? "1" : "0";
    const { logs } = await req(`/api/logs/history?worker=${encodeURIComponent(arg1)}&only_errors=${onlyErr}&limit=30`);
    for (const l of logs) {
      console.log(`[${l.timestamp}] [${l.outcome}${l.status ? " " + l.status : ""}] ${l.method} ${l.url}`);
    }
    return;
  }

  if (cmd === "prompt") {
    const { prompt } = await req("/api/ai/prompt");
    console.log(prompt);
    return;
  }

  console.error(`未知命令: ${cmd}`);
  process.exit(1);
}

main().catch((e) => {
  console.error(`[cf-cockpit] ${e.message}`);
  process.exit(1);
});
