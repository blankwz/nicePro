import { $, api, esc, state, toast } from "./core.js";
import { createArchitecture } from "./architecture.js";
import { domainKey, renderProjectDomain } from "./domains.js";
import { updateOverviewResource, renderOverview } from "./overview.js";
import { renderProjects, loadProjects, activateProject, loadAccount } from "./projects.js";
import { loadSyncHistory, loadBackupsDropdown } from "./sync-panel.js";
import { loadWorkers } from "./workers.js";
import { loadD1List, loadTablePage } from "./d1.js";
import { loadR2Buckets, loadR2Objects } from "./r2.js";
import { loadWorkerMetrics, loadLogHistory } from "./logs.js";
import { loadStudioOverview } from "./studio.js";
import { maybeAutoStartTour } from "./tour.js";

export const architecture = createArchitecture({
  api,
  onData: updateOverviewResource,
  onDomains: (id, result) => {
    const project = state.projects.find((item) => item.id === id);
    if (!project) return;
    state.projectDomains.set(id, { key: domainKey(project), result });
    if (state.activeProject?.id === id) renderProjectDomain(project);
    renderProjects();
  },
  onNavigate: (tab, options = {}) => {
    if (tab === "studio" && (options.sourceId || options.table || options.viewId)) {
      switchTab("studio", { skipStudioReload: true });
      loadStudioOverview(options);
      window.scrollTo(0, 0);
      return;
    }
    switchTab(tab);
    if (tab === "d1" && options.table) {
      state.d1Table = options.table;
      state.d1Page = 1;
      $("#d1-search").value = "";
      document.querySelectorAll("#d1-tables .list-item").forEach((item) => item.classList.toggle("active", item.dataset.table === options.table));
      loadTablePage();
    }
    if (tab === "r2" && options.prefix !== undefined) {
      $("#r2-prefix").value = options.prefix;
      loadR2Objects(false);
    }
    window.scrollTo(0, 0);
  },
});

export function updateCfOpsVisibility(project) {
  const btn = $("#btn-enter-cf-ops");
  if (!btn) return;
  const hasCf = Boolean(project && (project.worker_name || project.d1_id || project.r2_bucket));
  btn.hidden = !hasCf;
}

export function switchTab(tab, opts = {}) {
  const target = document.getElementById(`tab-${tab}`)?.classList.contains("panel") ? tab : "studio";
  const isStudio = target === "studio";

  document.body.dataset.mode = isStudio ? "studio" : "ops";
  const opsNav = $("#ops-subnav");
  const opsMain = $("#ops-main");
  const opsFooter = $("#ops-footer");
  if (opsNav) opsNav.hidden = isStudio;
  if (opsMain) opsMain.hidden = isStudio;
  if (opsFooter) opsFooter.hidden = isStudio;

  document.querySelectorAll(".nav-btn").forEach((b) => {
    const active = b.dataset.tab === target;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
    b.tabIndex = active ? 0 : -1;
  });
  document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));

  const cfOpsBtn = $("#btn-enter-cf-ops");
  if (cfOpsBtn) cfOpsBtn.classList.toggle("primary", !isStudio);

  if (location.hash !== `#${target}`) history.replaceState(null, "", `#${target}`);
  if (target === "projects") architecture.redraw();
  if (isStudio && !opts.skipStudioReload) loadStudioOverview();
}

$("#btn-enter-cf-ops")?.addEventListener("click", () => {
  if (document.body.dataset.mode === "ops") {
    switchTab("studio");
    return;
  }
  const p = state.activeProject;
  const defaultOpsTab = p?.worker_name ? "projects" : p?.d1_id ? "d1" : p?.r2_bucket ? "r2" : "projects";
  switchTab(defaultOpsTab);
});

$("#btn-back-to-studio")?.addEventListener("click", () => {
  switchTab("studio");
  window.scrollTo(0, 0);
});

$("#btn-open-projects-mgr")?.addEventListener("click", () => {
  document.querySelectorAll("details.more-menu[open]").forEach((d) => { d.open = false; });
  switchTab("projects");
  window.scrollTo(0, 0);
});

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => { switchTab(btn.dataset.tab); window.scrollTo(0, 0); });
  btn.addEventListener("keydown", (event) => {
    const tabs = [...document.querySelectorAll(".nav-btn")];
    let index = tabs.indexOf(btn);
    if (event.key === "ArrowRight") index = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") index = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") index = 0;
    else if (event.key === "End") index = tabs.length - 1;
    else return;
    event.preventDefault();
    switchTab(tabs[index].dataset.tab);
    tabs[index].focus();
  });
});

document.querySelectorAll(".panel").forEach((panel) => {
  panel.setAttribute("role", "tabpanel");
});
window.addEventListener("hashchange", () => switchTab(location.hash.slice(1) || "studio"));
$(".logo").onclick = (e) => { e.preventDefault(); switchTab("studio"); window.scrollTo(0, 0); };

/* ==================== THEME SWITCHER (V1 / V2 / V3) ==================== */
const THEME_META = {
  v1: { label: "暗夜", color: "#09090b" },
  v2: { label: "明快", color: "#f6f7f9" },
  v3: { label: "遥测", color: "#090b0e" },
};

function applyTheme(theme, notify = false) {
  const next = THEME_META[theme] ? theme : "v1";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("cf-cockpit-theme", next); } catch {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = THEME_META[next].color;
  document.querySelectorAll("[data-theme-set]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.themeSet === next));
  });
  requestAnimationFrame(() => architecture.redraw());
  if (notify) toast(`已切换至「${THEME_META[next].label}」主题`);
}

document.querySelectorAll("[data-theme-set]").forEach((btn) => {
  btn.addEventListener("click", () => applyTheme(btn.dataset.themeSet, true));
});
window.addEventListener("keydown", (event) => {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const map = { "1": "v1", "2": "v2", "3": "v3" };
  if (!map[event.key]) return;
  event.preventDefault();
  applyTheme(map[event.key], true);
});
applyTheme(document.documentElement.dataset.theme || "v1", false);
$("#local-address").textContent = location.host;
switchTab(location.hash.slice(1) || "studio", { skipStudioReload: true });

export async function initAll() {
  const button = $("#btn-refresh-acc");
  if (button) button.disabled = true;
  state.projectDomains.clear();
  const projectsReady = loadProjects().catch((error) => {
    $("#projects-grid").innerHTML = `<div class="empty-state"><strong>项目读取失败</strong>${esc(error.message)}</div>`;
  }).finally(() => {
    maybeAutoStartTour();
  });
  const resourcesReady = Promise.allSettled([loadWorkers(), loadD1List(), loadR2Buckets()]).then(async (results) => {
    ["workers", "d1", "r2"].forEach((key, index) => {
      state.resourceStatus[key] = results[index].status === "fulfilled" ? "ready" : "error";
    });
    if (state.resourceStatus.d1 === "error") $("#d1-tables").textContent = "数据库读取失败，可刷新凭据重试";
    if (state.resourceStatus.r2 === "error") $("#r2-objects").textContent = "存储桶读取失败，可刷新凭据重试";
    await projectsReady;
    if (state.activeProject) {
      // 仅刷新依赖云端列表的下拉与概览，不重复触发 Studio 重载
      renderOverview();
      if (state.activeProject.d1_id) {
        $("#d1-select").value = state.activeProject.d1_id;
        $("#sync-d1-select").value = state.activeProject.d1_id;
      }
      if (state.activeProject.r2_bucket) {
        $("#r2-select").value = state.activeProject.r2_bucket;
        $("#sync-r2-bucket").value = state.activeProject.r2_bucket;
      }
      if (state.activeProject.worker_name) {
        $("#log-worker-select").value = state.activeProject.worker_name;
      }
    } else renderOverview();
  });
  try {
    await Promise.all([loadAccount(), resourcesReady, projectsReady, loadSyncHistory(), loadBackupsDropdown()]);
    if (!state.activeProject) { loadWorkerMetrics(); loadLogHistory(); }
  } finally {
    if (button) button.disabled = false;
  }
}

for (const [id, name] of Object.entries({
  "sync-d1-select": "备份与恢复的 D1 数据库", "sync-d1-r2": "备份保存位置", "sync-backup-select": "本地备份快照", "tt-timestamp": "Time Travel 目标时间戳",
  "deploy-dir": "本地 Worker 目录", "deploy-msg": "本次发版说明", "sec-name": "Secret 名称", "sec-val": "新密钥值",
  "d1-select": "D1 数据库", "d1-search": "搜索当前数据表", "d1-sql": "SQL 查询语句", "r2-select": "R2 存储桶", "r2-prefix": "R2 对象前缀", "r2-upload": "选择上传文件",
  "log-worker-select": "日志 Worker", "log-search": "历史日志关键词",
})) document.getElementById(id)?.setAttribute("aria-label", name);

initAll().catch((error) => toast(`加载失败：${error.message}`));
