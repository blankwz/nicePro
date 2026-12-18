import { $, api, esc, state, toast } from "./core.js";
import { ensureProjectDomain, resolvedDomain, domainSource } from "./domains.js";
import { renderOverview } from "./overview.js";
import { switchTab, initAll, updateCfOpsVisibility } from "./app.js";
import { loadD1Tables, runCustomSql } from "./d1.js";
import { loadR2Objects } from "./r2.js";
import { selectWorker } from "./workers.js";
import { es, loadWorkerMetrics, loadLogHistory, stopTail } from "./logs.js";
import { loadStudioOverview } from "./studio.js";

/* ==================== ACCOUNT ==================== */
export async function loadAccount() {
  const badge = $("#acc-badge");
  try {
    const d = await api("/api/account");
    badge.classList.remove("err");
    badge.classList.add("connected");
    const multi = d.accounts_count > 1 ? ` · ${d.accounts_count} 个账号(取第一个)` : "";
    badge.textContent = `${d.account_name || d.account_id} · ${d.auth_source}${multi}`;
    badge.title = d.accounts_count > 1
      ? `检测到 ${d.accounts_count} 个账号：${(d.accounts || []).map((a) => a.name).join("、")}。当前使用第一个，如需指定请设置 CLOUDFLARE_ACCOUNT_ID`
      : badge.textContent;
  } catch (err) {
    badge.classList.remove("connected");
    badge.classList.add("err");
    badge.textContent = "Cloudflare 连接失败";
    badge.title = err.message;
  }
}

$("#btn-refresh-acc").onclick = async () => {
  try {
    await api("/api/account/refresh", { method: "POST" });
    await initAll();
    toast("凭据与资源已刷新");
  } catch (e) { toast(e.message); }
};

let preferredProjectId;
try { preferredProjectId = sessionStorage.getItem("cf-cockpit-project"); } catch {}
function rememberProject(id) {
  preferredProjectId = id;
  try { sessionStorage.setItem("cf-cockpit-project", id); } catch {}
}

/* ==================== AI PROMPT & JSON IMPORT ==================== */
async function copyAiPrompt() {
  try {
    const { prompt } = await api("/api/ai/prompt");
    await navigator.clipboard.writeText(prompt);
    toast("已复制 AI 接入提示词！直接粘贴发给其他项目的 AI 即可");
  } catch (e) { toast(`复制失败：${e.message}`); }
}

$("#btn-copy-ai-prompt").onclick = copyAiPrompt;
$("#btn-ai-prompt-2").onclick = copyAiPrompt;
$("#btn-toggle-ai-import").onclick = () => {
  document.querySelectorAll("details.more-menu[open]").forEach((d) => { d.open = false; });
  switchTab("projects");
  const c = $("#ai-import-card");
  c.hidden = !c.hidden;
  if (!c.hidden) { c.scrollIntoView({ block: "start" }); $("#ai-import-json").focus({ preventScroll: true }); }
};
$("#btn-project-import").onclick = () => $("#btn-toggle-ai-import").click();
$("#btn-close-ai-import").onclick = () => { $("#ai-import-card").hidden = true; };
$("#btn-do-ai-import").onclick = async () => {
  const raw = $("#ai-import-json").value.trim();
  if (!raw) return toast("请先粘贴 AI 生成的 JSON");
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { return toast(`JSON 格式错误：${e.message}`); }
  try {
    const res = await api("/api/projects/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parsed),
    });
    $("#ai-import-json").value = "";
    $("#ai-import-card").hidden = true;
    await loadProjects();
    if (res.projects?.[0]) activateProject(res.projects[0], false);
    toast(`成功导入 ${res.count} 个项目！已自动加载表说明与常用查询`);
  } catch (e) { toast(`导入失败：${e.message}`); }
};

$("#btn-export-proj-json").onclick = () => {
  if (!state.activeProject) return toast("请先选择一个项目");
  location.href = `/api/projects/${encodeURIComponent(state.activeProject.id)}/export`;
};

function renderProjectGuide(p) {
  const card = $("#proj-guide-card");
  if (!p) { card.hidden = true; return; }
  card.hidden = false;
  $("#proj-guide-title").textContent = "项目结构说明书";
  const docs = p.schema_docs || {};
  const tablesHtml = Object.entries(docs.tables || {})
    .map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td><span class="badge blue">${esc(v.label)}</span></td><td class="doc-description">${esc(v.description)}</td></tr>`)
    .join("");
  const r2Html = Object.entries(docs.r2_prefixes || {})
    .map(([k, v]) => `<div class="prefix-doc"><code>${esc(k)}</code><p>${esc(v)}</p></div>`)
    .join("") || `<span class="muted">暂无 R2 目录说明</span>`;
  const origin = location.origin;
  $("#proj-guide-body").innerHTML = `
    <div class="guide-sec">
      <div class="card-head"><h4>架构白话说明与发版注意事项</h4><span class="badge blue">项目说明</span></div>
      <p>${esc(docs.architecture_summary || "暂未补充架构说明，可让该项目的 AI 通过 /api/projects/import 写入。")}</p>
      ${docs.deploy_notes ? `<div class="guide-notes"><strong>发版注意事项</strong>${esc(docs.deploy_notes)}</div>` : ""}
      <details class="resource-docs"><summary>资源绑定与本地目录</summary>
      <dl><dt>Worker</dt><dd><code>${esc(p.worker_name || "未绑定")}</code></dd><dt>D1 数据库</dt><dd><code>${esc(p.d1_name || "未绑定")}</code></dd><dt>R2 存储桶</dt><dd><code>${esc(p.r2_bucket || "未绑定")}</code></dd><dt>Worker 目录</dt><dd>${esc(p.local_worker_dir || "未设置")}</dd><dt>文件目录</dt><dd>${esc(p.local_files_dir || "未设置")}</dd></dl>
      </details>
      <details class="resource-docs"><summary>AI 发布与运维命令（HTTP / CLI）</summary>
      <pre>POST ${esc(origin)}/api/projects/${esc(p.id)}/deploy
Body: {"message": "更新说明", "migrate": false}

# nicePro CLI 运维命令：
pnpm nicepro cockpit
pnpm nicepro doctor --state ./data/console-state.json --profile sqlite-local</pre>
      </details>
    </div>
    <div class="guide-sec">
      <div class="card-head"><h4>数据表字典与存储约定</h4><div class="row-gap"><button class="btn sm primary" data-guide-studio>多库数据看板 →</button>${p.d1_id ? `<button class="btn sm" data-guide-d1>D1 浏览器 →</button>` : ""}</div></div>
      ${tablesHtml ? `<div class="doc-table-wrap"><table><thead><tr><th>表名</th><th>中文用途</th><th>说明</th></tr></thead><tbody>${tablesHtml}</tbody></table></div>` : `<div class="empty-state">尚未填写表结构说明，可通过 AI 导入补全。</div>`}
      <div class="prefix-docs">${r2Html}</div>
    </div>`;
  card.querySelector("[data-guide-studio]")?.addEventListener("click", () => { switchTab("studio"); window.scrollTo(0, 0); });
  card.querySelector("[data-guide-d1]")?.addEventListener("click", () => { switchTab("d1"); window.scrollTo(0, 0); });
}

function renderGlobalProjSelect() {
  const sel = $("#global-proj-select");
  sel.innerHTML = `<option value="">全部账号资源（不限项目）</option>`;
  for (const p of state.projects) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    sel.append(opt);
  }
  sel.value = state.activeProject?.id || "";
}

$("#global-proj-select").onchange = () => {
  const id = $("#global-proj-select").value;
  if (!id) {
    state.activeProject = null;
    rememberProject("");
    updateCfOpsVisibility(null);
    renderProjectGuide(null);
    renderOverview();
    renderProjects();
    renderD1SavedQueries();
    renderR2PrefixPills();
    renderDeployNotes();
    if (document.body.dataset.mode === "studio") loadStudioOverview();
    toast("已切换为查看全部账号资源");
    return;
  }
  const found = state.projects.find((p) => p.id === id);
  if (found) activateProject(found, true);
};

function renderD1SavedQueries() {
  const box = $("#d1-saved-queries");
  box.textContent = "";
  const queries = state.activeProject?.schema_docs?.saved_queries || [];
  if (!queries.length) return;
  const label = document.createElement("span");
  label.className = "muted";
  label.textContent = "快捷查询：";
  box.append(label);
  for (const q of queries) {
    const btn = document.createElement("button");
    btn.className = "btn sm";
    btn.textContent = q.label;
    btn.title = q.sql;
    btn.onclick = () => { $("#d1-sql").value = q.sql; runCustomSql(); };
    box.append(btn);
  }
}

function renderR2PrefixPills() {
  const box = $("#r2-prefix-pills");
  box.textContent = "";
  const prefixes = state.activeProject?.schema_docs?.r2_prefixes || {};
  const entries = Object.entries(prefixes);
  if (!entries.length) return;
  for (const [prefix, desc] of entries) {
    const btn = document.createElement("button");
    btn.className = "btn sm";
    btn.innerHTML = `<code>${esc(prefix)}</code><span>${esc(desc)}</span>`;
    btn.onclick = () => {
      $("#r2-prefix").value = prefix;
      loadR2Objects(false);
    };
    box.append(btn);
  }
}

function renderDeployNotes() {
  const box = $("#deploy-notes-box");
  const notes = state.activeProject?.schema_docs?.deploy_notes || "";
  if (!notes) { box.hidden = true; return; }
  box.hidden = false;
  box.textContent = `发版注意事项（${state.activeProject.name}）：${notes}`;
}

/* ==================== 0. PROJECTS ==================== */
let editingProjId = "";

export function renderProjects() {
  const grid = $("#projects-grid");
  grid.textContent = "";
  $("#projects-count").textContent = state.projects.length;
  $("#projects-total").textContent = state.projects.length;
  for (const p of state.projects) {
    ensureProjectDomain(p);
    const active = state.activeProject?.id === p.id;
    const domain = resolvedDomain(p);
    const card = document.createElement("div");
    card.className = `proj-card${state.activeProject?.id === p.id ? " active" : ""}`;
    const engineChips = [];
    if (p.d1_id) engineChips.push(`<span class="engine-chip" data-engine="d1">D1 · ${esc(p.d1_name || "已绑定")}</span>`);
    if (p.local_sqlite_path) engineChips.push(`<span class="engine-chip" data-engine="sqlite">SQLite</span>`);
    for (const s of p.db_sources || []) {
      engineChips.push(`<span class="engine-chip" data-engine="${esc(s.provider)}">${esc(s.provider.toUpperCase())} · ${esc(s.label)}</span>`);
    }
    if (p.nicepro?.base_url) engineChips.push(`<span class="engine-chip" data-engine="nicepro_http">nicePro API</span>`);
    else if (p.nicepro?.active_engine && !p.d1_id && !p.local_sqlite_path) {
      const eng = String(p.nicepro.active_engine).toLowerCase();
      engineChips.push(`<span class="engine-chip" data-engine="${esc(eng)}">${esc(eng.toUpperCase())}</span>`);
    }
    if (p.worker_name) engineChips.push(`<span class="proj-res-chip">Worker: ${esc(p.worker_name)}</span>`);
    if (p.r2_bucket) engineChips.push(`<span class="proj-res-chip">R2: ${esc(p.r2_bucket)}</span>`);

    card.innerHTML = `
      <div class="row-gap" style="justify-content:space-between">
        <strong>${esc(p.name)}</strong>
        <span class="badge ${active ? "blue" : "gray"}">${active ? "当前项目" : "已接入"}</span>
      </div>
      <div class="muted">${esc(p.description || "Cloudflare / nicePro 项目")}</div>
      <div class="proj-meta">${engineChips.join("")}</div>
      ${domain ? `<a class="project-link" href="${esc(domain.href)}" target="_blank" rel="noopener noreferrer">${esc(domain.host)} ↗</a><span class="project-domain-note">${domainSource(p)}</span>` : `<span class="project-domain-note">${p.nicepro?.base_url ? `本地服务：${esc(p.nicepro.base_url)}` : state.projectDomains.get(p.id)?.result ? "未发现线上域名，可编辑项目填写" : "正在查找访问地址…"}</span>`}
      <div class="row-gap project-actions">
        <button class="btn ${active ? "" : "primary "}sm" data-act="use" ${active ? "disabled" : ""}>${active ? "当前项目" : "切到此项目"}</button>
        <button class="btn sm blue" data-act="studio">数据看板</button>
        <button class="btn sm" data-act="edit">编辑</button>
        <button class="btn sm danger" data-act="del">删除</button>
      </div>`;
    card.querySelector('[data-act="use"]').onclick = () => activateProject(p, true);
    card.querySelector('[data-act="studio"]').onclick = () => { activateProject(p, false); switchTab("studio"); };
    card.querySelector('[data-act="edit"]').onclick = () => openProjectForm(p);
    card.querySelector('[data-act="del"]').onclick = async () => {
      if (!confirm(`删除项目配置「${p.name}」（不会删 Cloudflare 线上资源）？`)) return;
      try {
        await api(`/api/projects/${encodeURIComponent(p.id)}`, { method: "DELETE" });
        await loadProjects();
        toast("已删除项目绑定");
      } catch (error) { toast(`删除失败：${error.message}`); }
    };
    grid.append(card);
  }
  if (!state.projects.length) {
    grid.innerHTML = `<div class="empty-state"><strong>开始接入你的第一个项目</strong>通过 AI 导入清单，或手动绑定 Worker、D1 与 R2 资源。</div>`;
  }
  const add = document.createElement("button");
  add.className = "proj-card proj-add";
  add.innerHTML = `<span class="add-mark" aria-hidden="true">+</span><strong>通过 AI 接入新项目</strong><span class="muted">导入项目清单，自动关联资源与说明书</span>`;
  add.onclick = () => $("#btn-toggle-ai-import").click();
  grid.append(add);
}

export function activateProject(p, notify = false) {
  state.activeProject = p;
  rememberProject(p.id);
  updateCfOpsVisibility(p);
  if (es) stopTail();
  renderGlobalProjSelect();
  renderProjectGuide(p);
  renderD1SavedQueries();
  renderR2PrefixPills();
  renderDeployNotes();
  renderOverview();
  if (document.body.dataset.mode === "studio") loadStudioOverview();
  state.d1Table = "";
  $("#d1-result").textContent = "选择数据表以浏览项目数据";
  $("#d1-meta").textContent = "点击左侧表浏览数据";
  $("#d1-pager").hidden = true;
  $("#row-drawer").hidden = true;
  $("#d1-tables").textContent = p.d1_id ? "加载表结构与行数…" : "此项目未绑定 D1 数据库";
  $("#r2-preview").textContent = "点击左侧任意文件预览或下载";
  $("#sync-local-dir").value = p.local_files_dir || "";
  $("#sync-r2-bucket").value = p.r2_bucket || "";
  $("#r2-select").value = p.r2_bucket || "";
  $("#sync-d1-r2").value = p.r2_bucket || "";
  $("#sync-r2-prefix").value = p.r2_prefix || "";
  $("#r2-prefix").value = p.r2_prefix || "";
  $("#sync-d1-select").value = p.d1_id || "";
  $("#d1-select").value = p.d1_id || "";
  $("#log-worker-select").value = p.worker_name || "";
  $("#deploy-dir").value = p.local_worker_dir || "";
  $("#log-console").textContent = "";
  $("#log-detail").textContent = "点击日志查看完整请求与堆栈";
  $("#worker-metrics").textContent = "";
  if (!p.r2_bucket) {
    $("#r2-objects").textContent = "此项目未绑定 R2 存储桶";
    $("#r2-usage").textContent = "";
    state.r2Objects = [];
    state.r2Cursor = null;
  }
  if (!p.worker_name) {
    state.activeWorker = "";
    $("#worker-detail-title").textContent = "此项目未绑定 Worker";
    $("#worker-versions").textContent = "可从左侧选择账号下的其他 Worker";
    $("#worker-secrets").textContent = "";
    $("#log-status").textContent = "此项目未绑定 Worker，请先选择要查看的 Worker";
    document.querySelectorAll("#workers-list .list-item").forEach((item) => item.classList.remove("active"));
  }

  if (p.r2_bucket) loadR2Objects(false);
  if (p.d1_id) loadD1Tables();
  if (p.worker_name) {
    selectWorker(p.worker_name);
    loadWorkerMetrics();
    loadLogHistory();
  }
  renderProjects();
  if (notify) toast(`已切换到项目「${p.name}」，所有面板已联动`);
}

function openProjectForm(p = null) {
  editingProjId = p?.id || "";
  $("#proj-form-title").textContent = p ? `编辑项目：${p.name}` : "新建项目绑定";
  $("#pf-name").value = p?.name || "";
  $("#pf-desc").value = p?.description || "";
  $("#pf-worker").value = p?.worker_name || "";
  $("#pf-d1").value = p?.d1_id || "";
  $("#pf-r2").value = p?.r2_bucket || "";
  $("#pf-prefix").value = p?.r2_prefix || "";
  $("#pf-wdir").value = p?.local_worker_dir || "";
  $("#pf-fdir").value = p?.local_files_dir || "";
  $("#pf-domain").value = p?.custom_domain || "";
  $("#pf-sqlite").value = p?.local_sqlite_path || "";
  $("#pf-np-url").value = p?.nicepro?.base_url || "";
  $("#pf-np-state").value = p?.nicepro?.state_file || "";
  $("#proj-form-card").hidden = false;
  $("#proj-form-card").scrollIntoView({ block: "start" });
  $("#pf-name").focus({ preventScroll: true });
}

$("#btn-new-proj").onclick = () => openProjectForm(null);
$("#btn-cancel-proj").onclick = () => { $("#proj-form-card").hidden = true; };
$("#btn-save-proj").onclick = async () => {
  const d1Opt = $("#pf-d1").selectedOptions[0];
  const existing = editingProjId ? state.projects.find((x) => x.id === editingProjId) : null;
  const npUrl = $("#pf-np-url").value.trim();
  const npState = $("#pf-np-state").value.trim();
  const nextNicepro =
    existing?.nicepro || npUrl || npState
      ? {
          ...(existing?.nicepro || { app_id: editingProjId || $("#pf-name").value.trim().toLowerCase() }),
          base_url: npUrl || undefined,
          console_url: npUrl ? `${npUrl.replace(/\/+$/, "")}/console` : existing?.nicepro?.console_url,
          state_file: npState || undefined,
        }
      : undefined;
  try {
    await api("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: editingProjId || undefined,
        name: $("#pf-name").value,
        description: $("#pf-desc").value,
        worker_name: $("#pf-worker").value,
        d1_id: $("#pf-d1").value,
        d1_name: d1Opt?.dataset.name || "",
        r2_bucket: $("#pf-r2").value,
        r2_prefix: $("#pf-prefix").value,
        local_worker_dir: $("#pf-wdir").value,
        local_files_dir: $("#pf-fdir").value,
        local_sqlite_path: $("#pf-sqlite").value.trim(),
        nicepro: nextNicepro,
        custom_domain: $("#pf-domain").value,
      }),
    });
    $("#proj-form-card").hidden = true;
    await loadProjects();
    toast("项目配置已保存");
  } catch (e) { toast(e.message); }
};

export async function loadProjects() {
  const { projects } = await api("/api/projects");
  state.projects = projects || [];
  renderGlobalProjSelect();
  renderProjects();
  const selected = state.projects.find((p) => p.id === (state.activeProject?.id || preferredProjectId));
  if (selected) activateProject(selected, false);
  else if (preferredProjectId == null && state.projects.length) activateProject(state.projects[0], false);
  else {
    state.activeProject = null;
    rememberProject("");
    updateCfOpsVisibility(null);
    renderGlobalProjSelect();
    renderProjectGuide(null);
    renderOverview();
    renderD1SavedQueries();
    renderR2PrefixPills();
    renderDeployNotes();
    renderProjects();
    if (document.body.dataset.mode === "studio") loadStudioOverview();
  }
}
