import { $, api, esc, fmtBytes, state, toast } from "./core.js";
import { loadProjects, activateProject } from "./projects.js";
import { switchTab } from "./app.js";
import { startTour } from "./tour.js";

const SENSITIVE_COL_RE = /secret|encrypted|password|passwd|token_hash|private_key|api_key|credential/i;
const SQL_HIST_KEY = "nicepro-studio-sql-history-v1";
const SIDEBAR_WIDTH_KEY = "nicepro-studio-sidebar-width";
const GRID_PREFS_KEY = "nicepro-studio-grid-prefs-v1";

function loadAllGridPrefs() {
  try {
    const raw = localStorage.getItem(GRID_PREFS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getCurrentGridPrefKey() {
  const projId = state.activeProject?.id || "default";
  const srcId = studioState.activeSourceId || "src";
  const target = studioState.activeTable || studioState.activeViewId || "sql";
  return `${projId}|${srcId}|${target}`;
}

function getGridPref(key) {
  const all = loadAllGridPrefs();
  const entry = all[key];
  return {
    hidden: Array.isArray(entry?.hidden) ? entry.hidden : [],
    widths: entry?.widths && typeof entry.widths === "object" ? entry.widths : {},
  };
}

function saveGridPref(key, patch) {
  try {
    const all = loadAllGridPrefs();
    const cur = getGridPref(key);
    all[key] = {
      hidden: patch.hidden !== undefined ? patch.hidden : cur.hidden,
      widths: patch.widths !== undefined ? patch.widths : cur.widths,
    };
    // 最多保留最近 60 张表的列偏好
    const keys = Object.keys(all);
    if (keys.length > 60) delete all[keys[0]];
    localStorage.setItem(GRID_PREFS_KEY, JSON.stringify(all));
  } catch {}
}

function formatSqlLiteral(val) {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  const str = typeof val === "object" ? JSON.stringify(val) : String(val);
  return `'${str.replace(/'/g, "''")}'`;
}

function buildInsertSqlForRow(tableName, row, cols) {
  const safeTable = `"${String(tableName || "table_name").replace(/"/g, '""')}"`;
  const usableCols = cols.filter((c) => row[c] !== "[已脱敏]");
  const colList = usableCols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
  const valList = usableCols.map((c) => formatSqlLiteral(row[c])).join(", ");
  return `INSERT INTO ${safeTable} (${colList}) VALUES (${valList});`;
}

let activeCellCtx = null;

function closeCellContextMenu() {
  const menu = $("#studio-cell-ctx");
  if (menu) menu.hidden = true;
  activeCellCtx = null;
}

function openCellContextMenu(e, row, colName, allCols) {
  const menu = $("#studio-cell-ctx");
  if (!menu) return;
  e.preventDefault();
  closeTopMenus();
  const val = row[colName];
  const src = getActiveSource();
  const isSqlTable = Boolean(src?.category === "sql" && studioState.activeTable);
  activeCellCtx = { row, colName, val, allCols };

  const head = $("#studio-cell-ctx-head");
  if (head) head.textContent = `${colName} = ${formatShortPlain(val)}`;

  const sqlBtn = menu.querySelector('[data-ctx-act="sql-filter"]');
  if (sqlBtn) sqlBtn.disabled = !isSqlTable;
  const hideBtn = menu.querySelector('[data-ctx-act="hide-col"]');
  if (hideBtn) hideBtn.disabled = allCols.length <= 1;

  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const x = Math.min(window.innerWidth - rect.width - 10, Math.max(8, e.clientX));
  const y = Math.min(window.innerHeight - rect.height - 10, Math.max(8, e.clientY));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

function syncColsPickerUi(cols) {
  const menu = $("#studio-cols-menu");
  const summary = $("#studio-cols-summary");
  const list = $("#studio-cols-list");
  if (!menu || !list) return;
  const isTableGrid = Boolean(
    (studioState.workMode === "sql" || (studioState.workMode === "data" && studioState.layout === "table")) &&
      cols &&
      cols.length > 0
  );
  menu.hidden = !isTableGrid;
  if (!isTableGrid) return;

  const prefKey = getCurrentGridPrefKey();
  const pref = getGridPref(prefKey);
  const hiddenSet = new Set(pref.hidden);
  const visibleCount = cols.filter((c) => !hiddenSet.has(c)).length;
  if (summary) {
    summary.textContent = hiddenSet.size > 0 ? `列 (${visibleCount}/${cols.length}) ▾` : "列 ▾";
  }

  list.innerHTML = cols
    .map(
      (c) =>
        `<label class="cols-item"><input type="checkbox" data-toggle-col="${esc(c)}" ${hiddenSet.has(c) ? "" : "checked"} /><span class="mono">${esc(c)}</span></label>`
    )
    .join("");
  list.onchange = (e) => {
    const cb = e.target.closest("[data-toggle-col]");
    if (!cb) return;
    const col = cb.dataset.toggleCol;
    const nextHidden = new Set(getGridPref(prefKey).hidden);
    if (cb.checked) {
      nextHidden.delete(col);
    } else {
      const remaining = cols.filter((c) => c !== col && !nextHidden.has(c)).length;
      if (remaining < 1) {
        cb.checked = true;
        return toast("至少保留 1 列显示");
      }
      nextHidden.add(col);
    }
    saveGridPref(prefKey, { hidden: [...nextHidden] });
    renderDataResult(studioState.lastResult);
  };
}

/* ==================== PERFORMANCE: BOUNDED CLIENT LRU CACHE & PREFETCH ==================== */

const QUERY_CACHE_MAX = 30;
const QUERY_CACHE_TTL_MS = 30_000;
const QUERY_CACHE_STALE_MS = 10_000;
const SOURCE_INSPECT_FRESH_MS = 30_000;

const queryCache = new Map(); // key -> { ts, data }
const prefetchInFlight = new Set();

function lruGet(key) {
  const entry = queryCache.get(key);
  if (!entry) return null;
  const age = Date.now() - entry.ts;
  if (age > QUERY_CACHE_TTL_MS) {
    queryCache.delete(key);
    return null;
  }
  // 刷新 LRU 位置
  queryCache.delete(key);
  queryCache.set(key, entry);
  return { data: entry.data, stale: age > QUERY_CACHE_STALE_MS };
}

function lruSet(key, data) {
  if (queryCache.has(key)) queryCache.delete(key);
  queryCache.set(key, { ts: Date.now(), data });
  if (queryCache.size > QUERY_CACHE_MAX) {
    const oldest = queryCache.keys().next().value;
    if (oldest !== undefined) queryCache.delete(oldest);
  }
}

function clearClientQueryCache() {
  queryCache.clear();
  prefetchInFlight.clear();
}

function makeTableCacheKey(projId, sourceId, table, page, limit, sortCol, sortDir, search) {
  return `tbl|${projId}|${sourceId}|${table}|${page}|${limit}|${sortCol || ""}|${sortDir || ""}|${search || ""}`;
}

function makeViewCacheKey(projId, sourceId, viewId, search) {
  return `view|${projId}|${sourceId}|${viewId}|${search || ""}`;
}

function nextQueryAbortSignal() {
  if (studioState.activeQueryController) {
    try { studioState.activeQueryController.abort(); } catch {}
  }
  studioState.activeQueryController = new AbortController();
  return studioState.activeQueryController.signal;
}

function isAbortErr(err) {
  return err && (err.name === "AbortError" || /aborted/i.test(String(err.message || "")));
}

function prefetchTablePage1(sourceId, tableName) {
  const projId = state.activeProject?.id;
  if (!projId || !sourceId || !tableName) return;
  const src = studioState.sources.find((s) => s.id === sourceId);
  if (!src || src.category !== "sql") return;
  if (["needs_env", "binding_only", "uninitialized", "offline"].includes(src.status)) return;
  const key = makeTableCacheKey(projId, sourceId, tableName, 1, studioState.limit, "", "DESC", "");
  if (lruGet(key) || prefetchInFlight.has(key)) return;
  prefetchInFlight.add(key);
  api(`/api/projects/${encodeURIComponent(projId)}/studio/query`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source_id: sourceId,
      table: tableName,
      page: 1,
      limit: studioState.limit,
      search: "",
    }),
  })
    .then((res) => {
      if (state.activeProject?.id === projId) lruSet(key, res);
    })
    .catch(() => {})
    .finally(() => prefetchInFlight.delete(key));
}

function bindHoverPrefetch(el, fn) {
  let timer = null;
  el.addEventListener("mouseenter", () => {
    clearTimeout(timer);
    timer = setTimeout(fn, 120);
  });
  el.addEventListener("mouseleave", () => {
    clearTimeout(timer);
    timer = null;
  });
}

const studioState = {
  projectId: "",
  overview: null,
  sources: [],
  activeSourceId: "",
  workMode: "data", // "data" | "schema" | "sql" | "compare"
  activeItemType: "table", // "table" | "view" | "sql"
  activeTable: "",
  activeViewId: "",
  layout: "table", // "table" | "cards" | "timeline"
  userLockedLayout: false,
  page: 1,
  limit: 50,
  total: 0,
  sortCol: "",
  sortDir: "DESC",
  lastResult: null,
  inspectedRow: null,
  inspectedRowIndex: -1,
  inspectorMode: "fields",
  editUnlocked: false,
  inspectorCreateMode: false,
  editDraft: {},
  editOriginal: {},
  pendingMutation: null, // { action, payload, sql }
  addPreset: "sqlite",
  tabs: [], // { key, engine, shortEngine, title, sourceId, itemType, table, viewId, workMode }
  activeTabKey: "",
  compareOnlyDiff: false,
  lastCompareData: null,
  schemaSubView: "columns", // "columns" | "er"
  schemaEditingDoc: false,
  erOnlyLinked: false,
  tableFilter: "",
  searchTimer: null,
  activeQueryController: null,
  revision: 0,
  timer: null,
};

function getActiveSource() {
  return studioState.sources.find((s) => s.id === studioState.activeSourceId) || null;
}

function shortEngineTag(kind) {
  return { sqlite: "SQLite", postgres: "PG", libsql: "libSQL", d1: "D1", nicepro_http: "API" }[kind] || kind;
}

function shortSourceName(src) {
  return src.label.replace(/^(SQLite|PostgreSQL|libSQL|Cloudflare D1)\s*[·-]\s*/i, "") || src.engine_label;
}

function fmtNum(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  return Number(val).toLocaleString("zh-CN");
}

function fmtTime(val) {
  if (!val) return "";
  const s = String(val);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.replace("T", " ").slice(0, 19);
  return s;
}

function statusTone(val) {
  const s = String(val ?? "").toLowerCase();
  if (/(ok|success|succeed|complet|active|healthy|ready|resolved|approved|done|online|200)/.test(s)) return "ok";
  if (/(fail|err|dead|reject|500|403|401|critical|offline)/.test(s)) return "err";
  if (/(pend|wait|open|run|warn|cool|retry|doing|needs_env|uninit|binding)/.test(s)) return "warn";
  return "gray";
}

function shortSourceStatus(src) {
  switch (src.status) {
    case "online": {
      const known = (src.tables || []).filter((t) => typeof t.row_count === "number" && t.row_count >= 0);
      if (src.category === "sql" && known.length) {
        const rows = known.reduce((a, t) => a + (t.row_count || 0), 0);
        return { cls: "ok", text: `${fmtNum(rows)} 行` };
      }
      return { cls: "ok", text: src.latency_ms != null ? `${src.latency_ms}ms` : "在线" };
    }
    case "ready": {
      const known = (src.tables || []).filter((t) => typeof t.row_count === "number" && t.row_count >= 0);
      if (src.category === "sql" && known.length) {
        const rows = known.reduce((a, t) => a + (t.row_count || 0), 0);
        return { cls: "ok", text: `${fmtNum(rows)} 行` };
      }
      return { cls: "blue", text: "就绪" };
    }
    case "needs_env": return { cls: "warn", text: "缺 env" };
    case "uninitialized": return { cls: "warn", text: "未建库" };
    case "binding_only": return { cls: "gray", text: "仅 Workers" };
    default: return { cls: "err", text: "离线" };
  }
}

function parseMaybeJson(val) {
  if (val && typeof val === "object") return val;
  if (typeof val === "string") {
    const t = val.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try { return JSON.parse(t); } catch { return null; }
    }
  }
  return null;
}

/** 零依赖轻量 JSON 语法着色 */
function highlightJsonHtml(value) {
  const raw = esc(JSON.stringify(value, null, 2));
  return raw.replace(
    /(&quot;(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\&])*?&quot;(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (match) => {
      let cls = "json-num";
      if (match.startsWith("&quot;")) {
        cls = match.endsWith(":") ? "json-key" : "json-str";
      } else if (/true|false/.test(match)) {
        cls = "json-bool";
      } else if (match === "null") {
        cls = "json-null";
      }
      return `<span class="${cls}">${match}</span>`;
    }
  );
}

async function copyText(text, label = "内容") {
  try {
    await navigator.clipboard.writeText(String(text ?? ""));
    toast(`已复制${label}`);
  } catch {
    toast("复制失败，请检查剪贴板权限");
  }
}

function formatCellHtml(col, val, opts = {}) {
  if (val === null || val === undefined) return `<span class="cell-null">NULL</span>`;
  if (val === "[已脱敏]") return `<span class="cell-redacted">已脱敏</span>`;
  if (typeof val === "boolean") {
    return `<span class="badge ${val ? "ok" : "gray"}">${val ? "true" : "false"}</span>`;
  }
  if (opts.isStatus && val !== "") {
    return `<span class="badge ${statusTone(val)}">${esc(val)}</span>`;
  }
  const parsed = parseMaybeJson(val);
  if (parsed !== null) {
    const label = Array.isArray(parsed)
      ? `[${parsed.length} 项]`
      : `{${Object.keys(parsed).length} 字段}`;
    return `<span class="cell-json" data-json-col="${esc(col)}" title="点击定位并展开 JSON">${esc(label)}</span>`;
  }
  const str = String(val);
  if (opts.isTime) return `<span class="mono">${esc(fmtTime(str))}</span>`;
  if (/^https?:\/\/\S+$/i.test(str)) {
    let short = str;
    try {
      const u = new URL(str);
      short = `${u.hostname}${u.pathname.length > 26 ? `${u.pathname.slice(0, 26)}…` : u.pathname}`;
    } catch {}
    if (opts.clickableLink) {
      return `<a class="cell-url" href="${esc(str)}" target="_blank" rel="noopener noreferrer">${esc(str)} ↗</a>`;
    }
    return `<span class="cell-url" title="${esc(str)}">${esc(short)}</span>`;
  }
  return esc(str);
}

function formatShortPlain(val) {
  if (val === null || val === undefined) return "NULL";
  if (val === "[已脱敏]") return "已脱敏";
  const parsed = parseMaybeJson(val);
  if (parsed !== null) {
    return Array.isArray(parsed) ? `[${parsed.length} 项]` : `{${Object.keys(parsed).length} 字段}`;
  }
  const s = String(val);
  return s.length > 48 ? `${s.slice(0, 48)}…` : s;
}

/* ==================== LOCAL SQL HISTORY ==================== */

function loadLocalSqlHistory() {
  try {
    const raw = localStorage.getItem(SQL_HIST_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function recordLocalSqlHistory(sql) {
  const clean = sql.trim();
  if (!clean) return;
  const list = loadLocalSqlHistory().filter((x) => x !== clean);
  list.unshift(clean);
  try { localStorage.setItem(SQL_HIST_KEY, JSON.stringify(list.slice(0, 12))); } catch {}
  renderSqlHistoryChips();
}

function renderSqlHistoryChips() {
  const box = $("#studio-sql-history-wrap");
  if (!box) return;
  const hist = loadLocalSqlHistory();
  box.textContent = "";
  if (!hist.length) return;
  const lbl = document.createElement("span");
  lbl.className = "muted";
  lbl.textContent = "最近：";
  box.append(lbl);
  for (const sql of hist.slice(0, 4)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn sm db-sql-hist-chip";
    btn.textContent = sql.length > 34 ? `${sql.slice(0, 34)}…` : sql;
    btn.title = sql;
    btn.onclick = () => {
      $("#studio-sql-input").value = sql;
      runStudioSql();
    };
    box.append(btn);
  }
}

/* ==================== CROSS-DB OPEN TABS ==================== */

function touchTab(tab) {
  const existingIdx = studioState.tabs.findIndex((t) => t.key === tab.key);
  if (existingIdx >= 0) {
    studioState.tabs[existingIdx] = { ...studioState.tabs[existingIdx], ...tab };
  } else {
    studioState.tabs.push(tab);
    if (studioState.tabs.length > 8) studioState.tabs.shift();
  }
  studioState.activeTabKey = tab.key;
  renderTabsBar();
}

function closeTab(key) {
  const idx = studioState.tabs.findIndex((t) => t.key === key);
  if (idx < 0) return;
  studioState.tabs.splice(idx, 1);
  if (studioState.activeTabKey === key) {
    const next = studioState.tabs[Math.max(0, idx - 1)];
    if (next) {
      activateTab(next);
    } else {
      studioState.activeTabKey = "";
      renderTabsBar();
    }
  } else {
    renderTabsBar();
  }
}

function activateTab(tab) {
  studioState.activeTabKey = tab.key;
  renderTabsBar();
  if (tab.workMode === "compare") {
    openComparisonView();
    return;
  }
  if (tab.sourceId && tab.sourceId !== studioState.activeSourceId) {
    selectSource(tab.sourceId, {
      table: tab.itemType === "table" ? tab.table : undefined,
      viewId: tab.itemType === "view" ? tab.viewId : undefined,
    });
    return;
  }
  if (tab.itemType === "table" && tab.table) {
    runTableBrowse(tab.table, 1);
  } else if (tab.itemType === "view" && tab.viewId) {
    runStudioView(tab.viewId);
  }
}

function renderTabsBar() {
  const bar = $("#studio-tabs-bar");
  if (!bar) return;
  if (studioState.tabs.length <= 1) {
    bar.hidden = true;
    bar.textContent = "";
    return;
  }
  bar.hidden = false;
  bar.textContent = "";
  for (const tab of studioState.tabs) {
    const active = tab.key === studioState.activeTabKey;
    const el = document.createElement("div");
    el.className = `db-tab${active ? " active" : ""}`;
    el.setAttribute("role", "tab");
    el.setAttribute("aria-selected", String(active));
    el.tabIndex = 0;
    el.title = tab.subtitle ? `${tab.title} · ${tab.subtitle}` : tab.title;
    el.innerHTML = `
      ${tab.workMode === "compare" ? `<span class="db-tab-ico" aria-hidden="true">⇄</span>` : `<span class="db-eng-dot" data-engine="${esc(tab.engine)}" aria-hidden="true"></span>`}
      <span class="db-tab-name">${esc(tab.title)}</span>
      ${tab.subtitle ? `<span class="db-tab-sub">${esc(tab.subtitle)}</span>` : ""}
      <button type="button" class="db-tab-close" aria-label="关闭标签">×</button>`;
    el.onclick = (e) => {
      if (e.target.closest(".db-tab-close")) {
        e.stopPropagation();
        closeTab(tab.key);
        return;
      }
      activateTab(tab);
    };
    el.onauxclick = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeTab(tab.key);
      }
    };
    if (!active && tab.itemType === "table" && tab.sourceId && tab.table) {
      bindHoverPrefetch(el, () => prefetchTablePage1(tab.sourceId, tab.table));
    }
    bar.append(el);
  }
}

/* ==================== TOOLBAR & STATUSBAR SYNC ==================== */

function syncToolbarControls() {
  const src = getActiveSource();
  const isSql = Boolean(src && src.category === "sql");
  const isCompare = studioState.workMode === "compare";

  const sqlTab = $("#btn-studio-mode-sql");
  if (sqlTab) sqlTab.hidden = !isSql;

  document.querySelectorAll("[data-work-mode]").forEach((btn) => {
    const active = !isCompare && btn.dataset.workMode === studioState.workMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  const styleGroup = $("#studio-view-style-group");
  if (styleGroup) styleGroup.hidden = studioState.workMode !== "data";
  const colsMenu = $("#studio-cols-menu");
  if (colsMenu && !(studioState.workMode === "sql" || (studioState.workMode === "data" && studioState.layout === "table"))) {
    colsMenu.hidden = true;
  }

  const canEditTable = Boolean(
    studioState.workMode === "data" &&
      studioState.activeItemType === "table" &&
      studioState.activeTable &&
      isSql &&
      src &&
      ["online", "ready"].includes(src.status)
  );
  if (!canEditTable && studioState.editUnlocked) {
    studioState.editUnlocked = false;
    studioState.inspectorCreateMode = false;
    studioState.pendingMutation = null;
  }
  const lockBtn = $("#btn-studio-edit-lock");
  if (lockBtn) {
    lockBtn.hidden = !canEditTable;
    lockBtn.classList.toggle("unlocked", studioState.editUnlocked);
    lockBtn.textContent = studioState.editUnlocked ? "🔓 编辑中" : "🔒 只读";
    lockBtn.title = studioState.editUnlocked
      ? "点击重新锁定为只读保护模式"
      : "默认只读保护，点击解锁当前表的安全行编辑（写入前预览 SQL）";
  }
  const addRowBtn = $("#btn-studio-add-row");
  if (addRowBtn) {
    addRowBtn.hidden = !(canEditTable && studioState.editUnlocked);
  }
  const inspLockBtn = $("#btn-inspector-toggle-lock");
  if (inspLockBtn) {
    inspLockBtn.hidden = !canEditTable;
    inspLockBtn.classList.toggle("unlocked", studioState.editUnlocked);
    inspLockBtn.textContent = studioState.editUnlocked ? "🔓 锁定只读" : "🔒 解锁编辑";
  }

  document.querySelectorAll("[data-studio-layout]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.studioLayout === studioState.layout);
  });

  const sqlDrawer = $("#studio-sql-drawer");
  if (sqlDrawer) sqlDrawer.hidden = !(studioState.workMode === "sql" && isSql);

  const searchWrap = $("#studio-search-wrap");
  if (searchWrap) searchWrap.hidden = isCompare || studioState.workMode === "schema";
  const searchClear = $("#btn-studio-search-clear");
  if (searchClear) searchClear.hidden = !$("#studio-search")?.value?.trim();

  const d1EditBtn = $("#btn-studio-open-d1-edit");
  if (d1EditBtn) {
    d1EditBtn.hidden = !(src && src.kind === "d1" && state.activeProject?.d1_id);
  }

  const engChip = $("#studio-active-engine");
  if (engChip) {
    if (isCompare) {
      engChip.hidden = false;
      engChip.dataset.engine = "postgres";
      engChip.textContent = "多库对拍";
    } else if (src) {
      engChip.hidden = false;
      engChip.dataset.engine = src.kind;
      engChip.textContent = src.engine_label;
    } else {
      engChip.hidden = true;
    }
  }

  const statusTarget = $("#studio-status-target");
  const statusAction = $("#btn-studio-status-action");
  if (statusTarget) {
    if (isCompare) {
      statusTarget.textContent = `跨库一致性对拍 · ${studioState.sources.filter((s) => s.category === "sql").length} 个 SQL 引擎`;
      if (statusAction) statusAction.hidden = true;
    } else if (src) {
      const parts = [src.target_summary, src.transport];
      if (src.size_bytes) parts.push(fmtBytes(src.size_bytes));
      if (src.latency_ms != null) parts.push(`${src.latency_ms}ms`);
      statusTarget.textContent = parts.filter(Boolean).join(" · ");
      if (statusAction) {
        if (src.kind === "d1" && state.activeProject?.d1_id) {
          statusAction.hidden = false;
          statusAction.textContent = "在 D1 编辑器中修改 / Time Travel ↗";
          statusAction.onclick = () => switchTab("d1");
        } else if (src.kind === "sqlite" && src.target_summary) {
          statusAction.hidden = false;
          statusAction.textContent = "复制目标名";
          statusAction.onclick = () => copyText(src.target_summary, "数据库文件名");
        } else {
          statusAction.hidden = true;
        }
      }
    } else {
      statusTarget.textContent = location.host;
      if (statusAction) statusAction.hidden = true;
    }
  }

  const limitSel = $("#studio-limit-select");
  if (limitSel) {
    limitSel.hidden = !(studioState.workMode === "data" && studioState.activeItemType === "table" && studioState.total > 0);
    limitSel.value = String(studioState.limit);
  }
}

function updatePager() {
  const pager = $("#studio-pager");
  const limitSel = $("#studio-limit-select");
  const showTableMeta = studioState.workMode === "data" && studioState.activeItemType === "table" && studioState.total > 0;
  if (limitSel) limitSel.hidden = !showTableMeta;
  if (!showTableMeta) {
    pager.hidden = true;
    return;
  }
  const pages = Math.max(1, Math.ceil(studioState.total / studioState.limit));
  pager.hidden = pages <= 1;
  $("#studio-page-info").textContent = `${studioState.page} / ${pages}`;
  $("#btn-studio-prev").disabled = studioState.page <= 1;
  $("#btn-studio-next").disabled = studioState.page >= pages;
}

/* ==================== LEFT SIDEBAR: DB TREE + TABLES ==================== */

function renderSourceList() {
  const listEl = $("#studio-source-list");
  const compareBtn = $("#btn-studio-compare");
  const sources = studioState.sources;
  const sqlCount = sources.filter((s) => s.category === "sql").length;

  if (compareBtn) {
    compareBtn.hidden = sqlCount < 2;
    compareBtn.classList.toggle("active", studioState.workMode === "compare");
  }

  if (!sources.length) {
    listEl.innerHTML = `<div class="db-side-empty">未发现数据库<br>点右上 <strong>+</strong> 挂载</div>`;
    return;
  }

  listEl.textContent = "";
  for (const src of sources) {
    const selected = studioState.workMode !== "compare" && src.id === studioState.activeSourceId;
    const st = shortSourceStatus(src);
    const row = document.createElement("div");
    row.className = `db-source-row${selected ? " active" : ""}`;
    row.dataset.engine = src.kind;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(selected));
    row.tabIndex = 0;
    row.title = `${src.label}\n${src.target_summary}\n${src.status_text}`;

    const shortName = shortSourceName(src);
    row.innerHTML = `
      <span class="db-eng-dot" data-engine="${esc(src.kind)}" aria-hidden="true"></span>
      <span class="db-source-main">
        <span class="db-source-title">
          <strong>${esc(shortName)}</strong>
          ${src.active ? `<em class="db-primary-tag">主</em>` : ""}
        </span>
        <span class="db-source-kind">${esc(src.engine_label)}${src.category === "http" ? " · 接口" : ""}</span>
      </span>
      <span class="db-source-right">
        <span class="db-status-tag tone-${st.cls}">${esc(st.text)}</span>
        ${src.editable ? `<button type="button" class="db-del-btn" data-del-src="${esc(src.id)}" title="移除此数据源" aria-label="移除">×</button>` : ""}
      </span>`;

    row.onclick = (e) => {
      if (e.target.closest("[data-del-src]")) return;
      selectSource(src.id);
    };
    row.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectSource(src.id);
      }
    };

    const delBtn = row.querySelector("[data-del-src]");
    if (delBtn) {
      delBtn.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`确定移除数据源「${src.label}」？（不会删除实际数据库）`)) return;
        try {
          await api(
            `/api/projects/${encodeURIComponent(state.activeProject.id)}/sources/${encodeURIComponent(src.id)}`,
            { method: "DELETE" }
          );
          clearClientQueryCache();
          toast(`已移除「${src.label}」`);
          await loadStudioOverview();
        } catch (err) {
          toast(`移除失败：${err.message}`);
        }
      };
    }

    listEl.append(row);
  }
}

function renderTableAndViewTree() {
  const src = getActiveSource();
  const tableList = $("#studio-table-list");
  const tablesCount = $("#studio-tables-count");
  const filterInput = $("#studio-table-filter");
  const viewsGroup = $("#studio-views-group");
  const viewList = $("#studio-view-list");
  const railEng = $("#studio-rail-engine");
  const railSum = $("#studio-rail-summary");
  const railStatus = $("#studio-rail-status");
  const capsEl = $("#studio-engine-caps");
  const kvEl = $("#studio-engine-kv");

  if (!src) {
    tablesCount.textContent = "0";
    if (filterInput) filterInput.hidden = true;
    tableList.innerHTML = `<div class="db-side-empty">请先在上方选择数据库</div>`;
    viewsGroup.hidden = true;
    railEng.textContent = "未选择";
    railSum.textContent = "";
    railStatus.textContent = "";
    capsEl.textContent = "";
    kvEl.textContent = "";
    return;
  }

  const allTables = src.tables || [];
  tablesCount.textContent = String(allTables.length);
  if (filterInput) {
    filterInput.hidden = allTables.length <= 6;
    if (allTables.length <= 6) {
      studioState.tableFilter = "";
      filterInput.value = "";
    }
  }

  const kw = studioState.tableFilter.trim().toLowerCase();
  const tables = kw
    ? allTables.filter(
        (t) =>
          t.name.toLowerCase().includes(kw) ||
          (t.label && t.label.toLowerCase().includes(kw))
      )
    : allTables;

  tableList.textContent = "";
  if (!tables.length) {
    tableList.innerHTML = `<div class="db-side-empty">${kw ? "无匹配的表名" : src.category === "sql" ? "暂无数据表，可点 ↻ 探查" : "该接口源未声明表"}</div>`;
  } else {
    const maxRows = Math.max(1, ...allTables.map((t) => (typeof t.row_count === "number" && t.row_count > 0 ? t.row_count : 0)));
    for (const t of tables) {
      const active =
        studioState.workMode !== "compare" &&
        studioState.activeItemType === "table" &&
        studioState.activeTable === t.name;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `db-nav-item${active ? " active" : ""}`;
      const rowText = t.row_count === null || t.row_count === undefined ? "—" : t.row_count < 0 ? "?" : fmtNum(t.row_count);
      const pct = typeof t.row_count === "number" && t.row_count > 0 ? Math.max(4, Math.round((t.row_count / maxRows) * 100)) : 0;
      btn.innerHTML = `
        <span class="db-nav-top">
          <span class="db-nav-name mono">${esc(t.name)}</span>
          <span class="db-nav-cnt mono">${esc(rowText)}</span>
        </span>
        ${t.label && t.label !== t.name ? `<span class="db-nav-sub">${esc(t.label)}</span>` : ""}
        ${pct > 0 ? `<span class="db-nav-bar"><span class="db-nav-fill" data-engine="${esc(src.kind)}" style="width:${pct}%"></span></span>` : ""}`;
      btn.onclick = () => {
        if (src.category === "sql") {
          if (["needs_env", "binding_only", "uninitialized", "offline"].includes(src.status)) {
            studioState.activeItemType = "table";
            studioState.activeTable = t.name;
            studioState.workMode = "data";
            renderTableAndViewTree();
            syncToolbarControls();
            $("#studio-active-name").textContent = `${t.name}`;
            $("#studio-meta").textContent = src.status_text;
            renderUnavailableState(src);
            return;
          }
          if (studioState.workMode === "sql") {
            $("#studio-sql-input").value = `SELECT * FROM "${t.name.replace(/"/g, '""')}" LIMIT 50;`;
            runStudioSql();
            return;
          }
          if (studioState.workMode === "schema") {
            studioState.activeItemType = "table";
            studioState.activeTable = t.name;
            renderTableAndViewTree();
            renderSchemaView();
            return;
          }
          studioState.sortCol = "";
          studioState.sortDir = "DESC";
          runTableBrowse(t.name, 1);
        } else {
          const matchedView = (src.views || []).find((v) => v.table === t.name || v.id.endsWith(`-${t.name}`));
          if (matchedView) runStudioView(matchedView.id);
          else toast(`HTTP API 源仅支持通过已声明的快捷视图读取`);
        }
      };
      if (!active && src.category === "sql" && !["needs_env", "binding_only", "uninitialized", "offline"].includes(src.status)) {
        bindHoverPrefetch(btn, () => prefetchTablePage1(src.id, t.name));
      }
      tableList.append(btn);
    }
  }

  const views = src.views || [];
  viewsGroup.hidden = views.length === 0;
  viewList.textContent = "";
  for (const v of views) {
    const active =
      studioState.workMode !== "compare" &&
      studioState.activeItemType === "view" &&
      studioState.activeViewId === v.id;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `db-nav-item${active ? " active" : ""}`;
    const tag = v.layout === "cards" ? "卡" : v.layout === "timeline" ? "时" : "表";
    btn.innerHTML = `
      <span class="db-nav-top">
        <span class="db-nav-name">${esc(v.title)}</span>
        <span class="db-nav-cnt">${tag}</span>
      </span>`;
    btn.onclick = () => {
      studioState.userLockedLayout = false;
      runStudioView(v.id);
    };
    viewList.append(btn);
  }

  railEng.textContent = src.engine_label;
  railEng.dataset.engine = src.kind;
  railSum.textContent = src.size_bytes ? fmtBytes(src.size_bytes) : src.dialect;
  railStatus.textContent = src.error ? `${src.status_text}：${src.error}` : src.status_text;
  railStatus.className = `studio-rail-status ${src.error ? "err" : "muted"}`;
  capsEl.innerHTML = (src.capabilities || [])
    .map(
      (c) =>
        `<span class="badge ${c.supported ? "ok" : "gray"}">${c.supported ? "✓" : "✕"} ${esc(c.label)}</span>`
    )
    .join("");
  const kvs = [
    ["引擎", src.engine_label],
    ["方言", src.dialect],
    ["传输", src.transport],
    ["目标", src.target_summary],
    ...(src.dataset_id ? [["Dataset", src.dataset_id]] : []),
  ];
  kvEl.innerHTML = kvs.map(([k, v]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(v)}</dd>`).join("");

  const savedBox = $("#studio-saved-queries");
  if (savedBox) {
    renderSavedSqlChips();
  }
  renderSqlHistoryChips();
}

function renderSavedSqlChips() {
  const savedBox = $("#studio-saved-queries");
  if (!savedBox) return;
  const queries = studioState.overview?.saved_queries || [];
  savedBox.textContent = "";
  if (!queries.length) return;
  const lbl = document.createElement("span");
  lbl.className = "muted";
  lbl.textContent = "收藏：";
  savedBox.append(lbl);
  for (const q of queries) {
    const chip = document.createElement("span");
    chip.className = "sql-saved-chip";
    chip.innerHTML = `<button type="button" class="sql-saved-chip-run" title="${esc(q.sql)}">${esc(q.label)}</button><button type="button" class="sql-saved-chip-del" title="移除收藏" aria-label="移除收藏">×</button>`;
    chip.querySelector(".sql-saved-chip-run").onclick = () => {
      $("#studio-sql-input").value = q.sql;
      closeSqlAutocomplete();
      runStudioSql();
    };
    chip.querySelector(".sql-saved-chip-del").onclick = async () => {
      if (!state.activeProject) return;
      try {
        const res = await api(
          `/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/saved-queries?label=${encodeURIComponent(q.label)}`,
          { method: "DELETE" }
        );
        if (studioState.overview) studioState.overview.saved_queries = res.saved_queries || [];
        renderSavedSqlChips();
        toast(`已移除收藏「${q.label}」`);
      } catch (err) {
        toast(`移除失败：${err.message}`);
      }
    };
    savedBox.append(chip);
  }
}

/* ==================== SQL AUTOCOMPLETE, FORMATTER, SAVED QUERIES & EXPLAIN ==================== */

const SQL_KEYWORDS = [
  "SELECT", "FROM", "WHERE", "ORDER BY", "GROUP BY", "HAVING", "LIMIT", "OFFSET",
  "LEFT JOIN", "INNER JOIN", "ON", "AND", "OR", "IN", "LIKE", "IS NULL", "IS NOT NULL",
  "DISTINCT", "COUNT(*)", "AS", "DESC", "ASC", "WITH", "CASE WHEN",
];

const sqlAcState = { items: [], activeIndex: 0, tokenStart: 0, tokenEnd: 0 };

function closeSqlAutocomplete() {
  const menu = $("#studio-sql-ac");
  if (menu) menu.hidden = true;
  sqlAcState.items = [];
}

function buildSqlSuggestions(text, caretPos, forceOpen = false) {
  const before = text.slice(0, caretPos);
  const dotMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]*)$/);
  const wordMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)$/);
  const src = getActiveSource();
  const tables = src?.tables || [];

  // 场景 1: 输入 `tableName.` -> 精准推荐该表列
  if (dotMatch) {
    const tblHint = dotMatch[1].toLowerCase();
    const prefix = dotMatch[2].toLowerCase();
    const matchedTbl = tables.find((t) => t.name.toLowerCase() === tblHint);
    const cols = matchedTbl?.columns || [];
    const items = cols
      .filter((c) => !prefix || c.name.toLowerCase().includes(prefix))
      .slice(0, 12)
      .map((c) => ({
        insert: c.name,
        label: c.name,
        kind: "col",
        kindText: c.pk ? "PK" : "列",
        sub: `${matchedTbl.name} · ${c.type || "TEXT"}`,
      }));
    return { items, start: caretPos - dotMatch[2].length, end: caretPos };
  }

  const word = wordMatch ? wordMatch[1] : "";
  const prefix = word.toLowerCase();
  if (!prefix && !forceOpen) return { items: [], start: caretPos, end: caretPos };

  const beforeWord = before.slice(0, caretPos - word.length);
  const afterFromOrJoin = /\b(FROM|JOIN)\s+["`]?$/i.test(beforeWord);

  // 解析 SQL 中已引用的表，优先推荐它们的列
  const mentionedTables = new Set();
  for (const m of text.matchAll(/\b(?:FROM|JOIN)\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?/gi)) {
    mentionedTables.add(m[1].toLowerCase());
  }
  if (!mentionedTables.size && studioState.activeTable) {
    mentionedTables.add(studioState.activeTable.toLowerCase());
  }

  const items = [];
  const seen = new Set();
  const push = (it) => {
    const key = `${it.kind}:${it.insert.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(it);
  };

  if (afterFromOrJoin) {
    for (const t of tables) {
      if (!prefix || t.name.toLowerCase().includes(prefix) || (t.label && t.label.toLowerCase().includes(prefix))) {
        push({
          insert: t.name,
          label: t.name,
          kind: "tbl",
          kindText: "表",
          sub: t.label && t.label !== t.name ? `${t.label} (${fmtNum(t.row_count)} 行)` : `${fmtNum(t.row_count)} 行`,
        });
      }
    }
    return { items: items.slice(0, 12), start: caretPos - word.length, end: caretPos };
  }

  // 先推荐引用表的列，再推荐表名，最后推荐关键词
  for (const t of tables) {
    if (!mentionedTables.has(t.name.toLowerCase())) continue;
    for (const c of t.columns || []) {
      if (!prefix || c.name.toLowerCase().includes(prefix)) {
        push({
          insert: c.name,
          label: c.name,
          kind: "col",
          kindText: c.pk ? "PK" : "列",
          sub: `${t.name} · ${c.type || "TEXT"}`,
        });
      }
    }
  }
  for (const t of tables) {
    if (!prefix || t.name.toLowerCase().includes(prefix)) {
      push({
        insert: t.name,
        label: t.name,
        kind: "tbl",
        kindText: "表",
        sub: t.label && t.label !== t.name ? t.label : `${fmtNum(t.row_count)} 行`,
      });
    }
  }
  for (const kw of SQL_KEYWORDS) {
    if (!prefix || kw.toLowerCase().startsWith(prefix)) {
      push({ insert: kw, label: kw, kind: "kw", kindText: "SQL", sub: "关键字" });
    }
  }

  return { items: items.slice(0, 10), start: caretPos - word.length, end: caretPos };
}

function renderSqlAutocomplete() {
  const menu = $("#studio-sql-ac");
  if (!menu) return;
  if (!sqlAcState.items.length) {
    menu.hidden = true;
    return;
  }
  if (sqlAcState.activeIndex >= sqlAcState.items.length) sqlAcState.activeIndex = 0;
  menu.innerHTML = sqlAcState.items
    .map(
      (it, idx) => `<button type="button" class="sql-ac-item${idx === sqlAcState.activeIndex ? " active" : ""}" data-ac-idx="${idx}" role="option" aria-selected="${idx === sqlAcState.activeIndex}">
        <span class="sql-ac-left"><span class="sql-ac-kind ${it.kind}">${esc(it.kindText)}</span><strong class="mono">${esc(it.label)}</strong></span>
        <span class="sql-ac-sub">${esc(it.sub)}</span>
      </button>`
    )
    .join("");
  menu.hidden = false;
  menu.onmousedown = (e) => {
    const btn = e.target.closest("[data-ac-idx]");
    if (!btn) return;
    e.preventDefault();
    acceptSqlSuggestion(Number(btn.dataset.acIdx));
  };
}

function acceptSqlSuggestion(idx) {
  const input = $("#studio-sql-input");
  const item = sqlAcState.items[idx];
  if (!input || !item) return;
  const val = input.value;
  const next = `${val.slice(0, sqlAcState.tokenStart)}${item.insert}${val.slice(sqlAcState.tokenEnd)}`;
  input.value = next;
  const pos = sqlAcState.tokenStart + item.insert.length;
  input.setSelectionRange(pos, pos);
  input.focus();
  closeSqlAutocomplete();
}

function refreshSqlAutocomplete(forceOpen = false) {
  const input = $("#studio-sql-input");
  if (!input) return;
  const pos = input.selectionStart ?? input.value.length;
  const { items, start, end } = buildSqlSuggestions(input.value, pos, forceOpen);
  sqlAcState.items = items;
  sqlAcState.activeIndex = 0;
  sqlAcState.tokenStart = start;
  sqlAcState.tokenEnd = end;
  renderSqlAutocomplete();
}

function formatSqlQuick(raw) {
  const clean = raw.trim().replace(/\s+/g, " ");
  if (!clean) return "";
  return clean
    .replace(/\s+\b(FROM|LEFT JOIN|RIGHT JOIN|INNER JOIN|JOIN|WHERE|GROUP BY|HAVING|ORDER BY|LIMIT|OFFSET)\b/gi, "\n$1")
    .replace(/\s+\b(AND|OR)\b/gi, "\n  $1");
}

async function runStudioExplain() {
  if (!state.activeProject || !studioState.activeSourceId) return;
  const sql = $("#studio-sql-input").value.trim();
  const errBox = $("#studio-sql-error");
  const card = $("#studio-explain-card");
  if (!sql) return toast("请输入只读 SELECT / WITH 语句");
  if (errBox) errBox.hidden = true;
  const btn = $("#btn-studio-explain-sql");
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/explain`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_id: studioState.activeSourceId, sql }),
    });
    const plan = res.plan;
    const verdictEl = $("#studio-explain-verdict");
    verdictEl.className = `badge ${plan.verdict === "index" ? "ok" : plan.verdict === "full_scan" ? "warn" : "blue"}`;
    verdictEl.textContent = plan.verdict === "index" ? `✓ ${plan.verdict_label}` : plan.verdict === "full_scan" ? `⚠ ${plan.verdict_label}` : plan.verdict_label;
    $("#studio-explain-meta").textContent = `${plan.engine_label} · ${plan.duration_ms} ms`;
    const linesEl = $("#studio-explain-lines");
    linesEl.innerHTML = (plan.lines?.length ? plan.lines : ["(无返回计划行)"])
      .map((line) => {
        const cls = /(USING\s+(?:COVERING\s+)?INDEX|Index\s+(?:Only\s+)?Scan|Bitmap Index Scan|USING\s+INTEGER\s+PRIMARY\s+KEY)/i.test(line)
          ? "idx"
          : /(\bSCAN\b|\bSeq Scan\b)/i.test(line)
          ? "scan"
          : "";
        return `<div class="sql-plan-line ${cls}">${esc(line)}</div>`;
      })
      .join("");
    card.hidden = false;
  } catch (err) {
    if (errBox) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function saveCurrentSqlFavorite() {
  if (!state.activeProject) return;
  const sql = $("#studio-sql-input").value.trim();
  const label = ($("#studio-save-sql-label").value || "").trim();
  const errBox = $("#studio-sql-error");
  if (errBox) errBox.hidden = true;
  if (!sql) return toast("SQL 不能为空");
  if (!label) {
    $("#studio-save-sql-label").focus();
    return toast("请填写收藏名称");
  }
  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/saved-queries`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label, sql }),
    });
    if (studioState.overview) studioState.overview.saved_queries = res.saved_queries || [];
    renderSavedSqlChips();
    $("#studio-save-sql-bar").hidden = true;
    $("#studio-save-sql-label").value = "";
    toast(`已收藏「${label}」`);
  } catch (err) {
    if (errBox) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    }
  }
}

/* ==================== SKELETON LOADER ==================== */

function renderTableSkeleton() {
  const canvas = $("#studio-canvas");
  const rows = Array.from({ length: 6 })
    .map(
      () => `<tr>
        <td><span class="skel skel-xs"></span></td>
        <td><span class="skel skel-sm"></span></td>
        <td><span class="skel skel-lg"></span></td>
        <td><span class="skel skel-md"></span></td>
        <td><span class="skel skel-sm"></span></td>
        <td><span class="skel skel-md"></span></td>
      </tr>`
    )
    .join("");
  canvas.innerHTML = `<div class="db-grid-wrap"><table class="db-data-table"><tbody>${rows}</tbody></table></div>`;
}

/* ==================== MAIN CANVAS RENDERERS ==================== */

function renderUnavailableState(src) {
  const canvas = $("#studio-canvas");
  let guideHtml = "";
  if (src.status === "needs_env") {
    const envMatch = src.status_text.match(/env:([A-Za-z0-9_]+)/);
    const varName = envMatch?.[1] || "NICEPRO_PG_DSN";
    const cmdText = `$env:${varName} = "postgres://user:pass@127.0.0.1:5432/dbname"\npnpm nicepro cockpit`;
    guideHtml = `
      <div class="db-guide-cmd">
        <div class="row-gap" style="justify-content:space-between;margin-bottom:6px">
          <span class="muted">设置环境变量后重启 Cockpit 即可直连（严禁明文落盘）：</span>
          <button type="button" class="btn sm" id="btn-copy-env-cmd">复制命令</button>
        </div>
        <pre class="mono">${esc(cmdText)}</pre>
      </div>`;
  } else if (src.status === "binding_only") {
    guideHtml = `<p class="muted">Cloudflare D1 Binding 仅在 Workers 运行时注入。如需本地直连查看，可点击左侧 <strong>+</strong> 添加 D1 REST 源，或通过项目绑定 Cloudflare D1。</p>`;
  } else if (src.kind === "nicepro_http") {
    guideHtml = `<p class="muted">nicePro HTTP 服务未在 <code>${esc(src.target_summary)}</code> 响应。启动 <code>pnpm nicepro serve</code> 后点击右上 ↻ 即可查数。</p>`;
  } else {
    guideHtml = `<p class="muted">${esc(src.error || src.status_text)}</p>`;
  }

  const declared = src.tables || [];
  const declaredHtml = declared.length
    ? `<div class="db-declared-preview">
        <div class="db-side-label" style="margin-bottom:8px">已声明数据表（${declared.length} 张）</div>
        <div class="db-declared-chips">${declared.map((t) => `<span class="db-decl-chip"><code class="mono">${esc(t.name)}</code>${t.label && t.label !== t.name ? `<span>${esc(t.label)}</span>` : ""}</span>`).join("")}</div>
      </div>`
    : "";

  canvas.innerHTML = `
    <div class="db-state-center">
      <div class="db-state-card" data-engine="${esc(src.kind)}">
        <div class="row-gap" style="justify-content:space-between">
          <span class="engine-chip" data-engine="${esc(src.kind)}">${esc(src.engine_label)}</span>
          <span class="badge ${shortSourceStatus(src).cls}">${esc(src.status_text)}</span>
        </div>
        <h2>${esc(src.label)}</h2>
        <div class="muted mono" style="font-size:12px">${esc(src.target_summary)} · ${esc(src.transport)}</div>
        ${guideHtml}
        <div class="row-gap" style="margin-top:4px">
          <button type="button" class="btn sm primary" id="btn-state-retry">重新探查连接</button>
          <div class="studio-caps-wrap" style="margin:0">${(src.capabilities || []).map((c) => `<span class="badge ${c.supported ? "ok" : "gray"}">${c.supported ? "✓" : "✕"} ${esc(c.label)}</span>`).join("")}</div>
        </div>
        ${declaredHtml}
      </div>
    </div>`;

  canvas.querySelector("#btn-state-retry")?.addEventListener("click", () => selectSource(src.id, { forceInspect: true }));
  canvas.querySelector("#btn-copy-env-cmd")?.addEventListener("click", () => {
    const pre = canvas.querySelector(".db-guide-cmd pre");
    if (pre) copyText(pre.textContent, "环境变量启动命令");
  });
}

function renderErDiagramHtml(src, tables, relations) {
  const linkedSet = new Set();
  for (const r of relations) {
    linkedSet.add(r.from_table);
    linkedSet.add(r.to_table);
  }
  const visibleTables =
    studioState.erOnlyLinked && linkedSet.size > 0
      ? tables.filter((t) => linkedSet.has(t.name))
      : tables;

  if (!visibleTables.length) {
    return `<div class="empty-state"><strong>暂无可绘制的数据表</strong>请先点击左侧 ↻ 探查表结构。</div>`;
  }

  // 计算每张表的被引用次数，让核心主表（如 items / prompts / products）优先靠前排列
  const inDegree = new Map();
  const outDegree = new Map();
  for (const t of visibleTables) {
    inDegree.set(t.name, 0);
    outDegree.set(t.name, 0);
  }
  for (const r of relations) {
    inDegree.set(r.to_table, (inDegree.get(r.to_table) || 0) + 1);
    outDegree.set(r.from_table, (outDegree.get(r.from_table) || 0) + 1);
  }
  const ordered = [...visibleTables].sort((a, b) => {
    const scoreA = (inDegree.get(a.name) || 0) * 3 + (outDegree.get(a.name) || 0);
    const scoreB = (inDegree.get(b.name) || 0) * 3 + (outDegree.get(b.name) || 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return (b.row_count || 0) - (a.row_count || 0);
  });

  // 3 列清爽网格拓扑布局
  const CARD_W = 248;
  const HEADER_H = 44;
  const ROW_H = 26;
  const MAX_SHOW_COLS = 9;
  const GAP_X = 76;
  const GAP_Y = 34;
  const PAD = 24;
  const colCount = ordered.length <= 2 ? ordered.length : 3;
  const colHeights = Array(colCount).fill(PAD);

  const fkColMap = new Map(); // "table.col" -> relation
  for (const r of relations) {
    fkColMap.set(`${r.from_table}.${r.from_column}`, r);
  }

  const nodeLayout = new Map();
  for (const t of ordered) {
    // 选当前最矮列放置，保持画布均衡紧凑
    let bestCol = 0;
    for (let i = 1; i < colCount; i++) {
      if (colHeights[i] < colHeights[bestCol]) bestCol = i;
    }
    const allCols = t.columns || [];
    // 优先展示 PK 与外键列，再展示普通列
    const sortedCols = [...allCols].sort((a, b) => {
      const pa = (a.pk ? 4 : 0) + (fkColMap.has(`${t.name}.${a.name}`) ? 2 : 0);
      const pb = (b.pk ? 4 : 0) + (fkColMap.has(`${t.name}.${b.name}`) ? 2 : 0);
      return pb - pa;
    });
    const shownCols = sortedCols.slice(0, MAX_SHOW_COLS);
    const moreCount = Math.max(0, allCols.length - shownCols.length);
    const h = HEADER_H + Math.max(1, shownCols.length) * ROW_H + (moreCount > 0 ? 24 : 8);
    const x = PAD + bestCol * (CARD_W + GAP_X);
    const y = colHeights[bestCol];
    colHeights[bestCol] = y + h + GAP_Y;
    nodeLayout.set(t.name, { table: t, x, y, w: CARD_W, h, shownCols, moreCount });
  }

  const stageW = PAD * 2 + colCount * CARD_W + Math.max(0, colCount - 1) * GAP_X;
  const stageH = Math.max(260, ...colHeights) + PAD;

  const getRowAnchorY = (node, colName) => {
    const idx = node.shownCols.findIndex((c) => c.name === colName);
    if (idx < 0) return node.y + HEADER_H / 2;
    return node.y + HEADER_H + idx * ROW_H + ROW_H / 2;
  };

  const edgeSvgs = [];
  for (let i = 0; i < relations.length; i++) {
    const r = relations[i];
    const fromNode = nodeLayout.get(r.from_table);
    const toNode = nodeLayout.get(r.to_table);
    if (!fromNode || !toNode) continue;

    const y1 = getRowAnchorY(fromNode, r.from_column);
    const y2 = getRowAnchorY(toNode, r.to_column);
    let x1;
    let x2;
    let cx1;
    let cx2;

    if (fromNode.x === toNode.x) {
      // 同列上下连线：走右侧圆弧避免穿过卡片文字
      x1 = fromNode.x + fromNode.w;
      x2 = toNode.x + toNode.w;
      const bulge = Math.min(64, 34 + Math.abs(y2 - y1) * 0.14);
      cx1 = x1 + bulge;
      cx2 = x2 + bulge;
    } else if (fromNode.x < toNode.x) {
      x1 = fromNode.x + fromNode.w;
      x2 = toNode.x;
      const dx = Math.max(36, (x2 - x1) * 0.5);
      cx1 = x1 + dx;
      cx2 = x2 - dx;
    } else {
      x1 = fromNode.x;
      x2 = toNode.x + toNode.w;
      const dx = Math.max(36, (x1 - x2) * 0.5);
      cx1 = x1 - dx;
      cx2 = x2 + dx;
    }

    const cls = r.source === "foreign_key" ? "er-edge fk" : "er-edge inferred";
    edgeSvgs.push(`
      <g class="${cls}" data-er-from="${esc(r.from_table)}" data-er-to="${esc(r.to_table)}">
        <path d="M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}" fill="none" />
        <circle cx="${x1}" cy="${y1}" r="3.2" class="er-dot-from" />
        <circle cx="${x2}" cy="${y2}" r="4" class="er-dot-to" />
      </g>`);
  }

  const cardsHtml = [...nodeLayout.values()]
    .map((n) => {
      const t = n.table;
      const rowsHtml = n.shownCols.length
        ? n.shownCols
            .map((c) => {
              const rel = fkColMap.get(`${t.name}.${c.name}`);
              const tag = c.pk
                ? `<span class="er-badge pk">PK</span>`
                : rel
                ? `<span class="er-badge ${rel.source === "foreign_key" ? "fk" : "inf"}" title="关联 ${esc(rel.to_table)}.${esc(rel.to_column)}">${rel.source === "foreign_key" ? "FK" : "→"}</span>`
                : `<span class="er-badge empty"></span>`;
              const note = t.column_notes?.[c.name];
              return `<div class="er-col-row" title="${esc(note ? `${c.name}: ${note}` : `${c.name} (${c.type || "TEXT"})`)}">
                <span class="er-col-left">${tag}<span class="mono er-col-name">${esc(c.name)}</span></span>
                <span class="mono er-col-type">${esc(note || c.type || "TEXT")}</span>
              </div>`;
            })
            .join("")
        : `<div class="er-col-row muted">未读取列结构</div>`;

      return `<div class="er-node${studioState.activeTable === t.name ? " active" : ""}" data-er-node="${esc(t.name)}" style="left:${n.x}px;top:${n.y}px;width:${n.w}px">
        <div class="er-node-head" data-engine="${esc(src.kind)}">
          <div class="er-node-title" data-er-inspect="${esc(t.name)}" title="点击查看 ${esc(t.name)} 完整列定义与中文说明">
            <strong class="mono">${esc(t.name)}</strong>
            ${t.label && t.label !== t.name ? `<small>${esc(t.label)}</small>` : ""}
          </div>
          <div class="row-gap" style="gap:4px;flex-shrink:0">
            <span class="er-row-cnt mono">${t.row_count != null && t.row_count >= 0 ? fmtNum(t.row_count) : "—"}</span>
            ${src.category === "sql" ? `<button type="button" class="er-open-btn" data-er-browse="${esc(t.name)}" title="浏览表数据">↗</button>` : ""}
          </div>
        </div>
        <div class="er-node-body">
          ${rowsHtml}
          ${n.moreCount > 0 ? `<div class="er-more muted">+ 还有 ${n.moreCount} 列（点击表名查看全部）</div>` : ""}
        </div>
      </div>`;
    })
    .join("");

  const relListHtml = relations.length
    ? `<div class="er-rel-strip">${relations
        .map(
          (r) => `<button type="button" class="er-rel-pill ${r.source === "foreign_key" ? "fk" : "inf"}" data-er-jump="${esc(r.from_table)}" title="点击定位 ${esc(r.from_table)}">
            <span class="mono">${esc(r.from_table)}.${esc(r.from_column)}</span>
            <span class="muted">→</span>
            <span class="mono">${esc(r.to_table)}.${esc(r.to_column)}</span>
            <em>${r.source === "foreign_key" ? "外键" : "推断"}</em>
          </button>`
        )
        .join("")}</div>`
    : `<div class="muted" style="font-size:12px;margin-top:10px">未检测到显式外键或 <code>*_id</code> 关联字段；所有数据表已平铺展示，点击表头可查看详情或编辑中文备注。</div>`;

  return `
    <section class="card er-card">
      <div class="card-head" style="margin-bottom:10px">
        <div class="row-gap">
          <h3 style="margin:0">ER 表关系图</h3>
          <span class="er-legend"><i></i>物理外键</span>
          <span class="er-legend dashed"><i></i>*_id 智能推断</span>
        </div>
        <div class="row-gap">
          ${linkedSet.size > 0 && linkedSet.size < tables.length ? `<label class="er-filter-check"><input id="chk-er-only-linked" type="checkbox" ${studioState.erOnlyLinked ? "checked" : ""} /> 仅看有关联的表 (${linkedSet.size}/${tables.length})</label>` : ""}
          <span class="muted" style="font-size:11.5px">悬停表卡片高亮关联 · 点击表头看列定义</span>
        </div>
      </div>
      <div class="er-viewport">
        <div class="er-stage" style="width:${stageW}px;height:${stageH}px">
          <svg class="er-svg" width="${stageW}" height="${stageH}" viewBox="0 0 ${stageW} ${stageH}" aria-hidden="true">${edgeSvgs.join("")}</svg>
          ${cardsHtml}
        </div>
      </div>
      ${relListHtml}
    </section>`;
}

function renderSchemaView() {
  const canvas = $("#studio-canvas");
  const src = getActiveSource();
  if (!src) {
    canvas.innerHTML = `<div class="empty-state">请先在左侧选择一个数据库</div>`;
    return;
  }

  const tables = src.tables || [];
  const relations = src.relations || [];
  const activeTbl = tables.find((t) => t.name === studioState.activeTable) || tables[0];
  const sorted = [...tables].sort((a, b) => (b.row_count || 0) - (a.row_count || 0));
  const totalRows = sorted.reduce((acc, t) => acc + (typeof t.row_count === "number" && t.row_count > 0 ? t.row_count : 0), 0);
  const maxRows = Math.max(1, ...sorted.map((t) => (typeof t.row_count === "number" && t.row_count > 0 ? t.row_count : 0)));

  $("#studio-active-name").textContent =
    studioState.schemaSubView === "er"
      ? `${src.label} · ER 关系图`
      : activeTbl
      ? `${activeTbl.name} · 表结构`
      : `${src.label} · 表结构`;
  $("#studio-meta").textContent = `${tables.length} 张表 · ${relations.length} 条关联 · 共 ${fmtNum(totalRows)} 行`;

  const subBarHtml = `
    <div class="row-gap" style="justify-content:space-between;margin-bottom:14px">
      <div class="db-seg" role="tablist" aria-label="结构视图模式">
        <button type="button" class="db-seg-btn${studioState.schemaSubView === "columns" ? " active" : ""}" data-schema-sub="columns">表分布与列定义</button>
        <button type="button" class="db-seg-btn${studioState.schemaSubView === "er" ? " active" : ""}" data-schema-sub="er">ER 关系图 (${relations.length})</button>
      </div>
      <div class="row-gap">
        <span class="engine-chip" data-engine="${esc(src.kind)}">${esc(src.engine_label)}</span>
        <span class="muted mono" style="font-size:11.5px">${src.size_bytes ? fmtBytes(src.size_bytes) : src.dialect}</span>
      </div>
    </div>`;

  if (studioState.schemaSubView === "er") {
    canvas.innerHTML = `<div class="db-padded">${subBarHtml}${renderErDiagramHtml(src, tables, relations)}</div>`;
    canvas.querySelectorAll("[data-schema-sub]").forEach((btn) => {
      btn.onclick = () => {
        studioState.schemaSubView = btn.dataset.schemaSub;
        renderSchemaView();
      };
    });
    canvas.querySelector("#chk-er-only-linked")?.addEventListener("change", (e) => {
      studioState.erOnlyLinked = e.target.checked;
      renderSchemaView();
    });

    // 悬停高亮连通子图
    const stage = canvas.querySelector(".er-stage");
    if (stage) {
      const nodes = stage.querySelectorAll(".er-node");
      const edges = stage.querySelectorAll(".er-edge");
      const setHighlight = (focusName) => {
        if (!focusName) {
          stage.classList.remove("has-focus");
          nodes.forEach((n) => n.classList.remove("lit"));
          edges.forEach((e) => e.classList.remove("lit"));
          return;
        }
        const litTables = new Set([focusName]);
        edges.forEach((e) => {
          const hit = e.dataset.erFrom === focusName || e.dataset.erTo === focusName;
          e.classList.toggle("lit", hit);
          if (hit) {
            litTables.add(e.dataset.erFrom);
            litTables.add(e.dataset.erTo);
          }
        });
        nodes.forEach((n) => n.classList.toggle("lit", litTables.has(n.dataset.erNode)));
        stage.classList.add("has-focus");
      };
      nodes.forEach((n) => {
        n.addEventListener("mouseenter", () => setHighlight(n.dataset.erNode));
        n.addEventListener("mouseleave", () => setHighlight(""));
      });
    }

    canvas.querySelectorAll("[data-er-inspect]").forEach((el) => {
      el.onclick = () => {
        studioState.activeTable = el.dataset.erInspect;
        studioState.schemaSubView = "columns";
        studioState.schemaEditingDoc = false;
        renderTableAndViewTree();
        renderSchemaView();
      };
    });
    canvas.querySelectorAll("[data-er-browse]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        studioState.workMode = "data";
        runTableBrowse(btn.dataset.erBrowse, 1);
      };
    });
    canvas.querySelectorAll("[data-er-jump]").forEach((btn) => {
      btn.onclick = () => {
        const target = canvas.querySelector(`.er-node[data-er-node="${CSS.escape(btn.dataset.erJump)}"]`);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
          target.classList.add("active");
        }
      };
    });
    return;
  }

  const distHtml = sorted.length
    ? sorted
        .map((t) => {
          const cnt = typeof t.row_count === "number" && t.row_count >= 0 ? t.row_count : null;
          const pct = cnt ? Math.max(3, Math.round((cnt / maxRows) * 100)) : 0;
          const share = cnt !== null && totalRows > 0 ? `${Math.round((cnt / totalRows) * 100)}%` : "";
          return `<button type="button" class="studio-dist-row${activeTbl?.name === t.name ? " active" : ""}" data-schema-table="${esc(t.name)}">
            <span class="studio-dist-name">
              <strong class="mono">${esc(t.name)}</strong>
              <small>${esc(t.label !== t.name ? t.label : t.description || "数据表")}</small>
            </span>
            <span class="studio-dist-track"><span class="studio-dist-fill" data-engine="${esc(src.kind)}" style="width:${pct}%"></span></span>
            <span class="studio-dist-val mono">${cnt === null ? "未探查" : `${fmtNum(cnt)} 行`}${share ? ` <em>${share}</em>` : ""}</span>
          </button>`;
        })
        .join("")
    : `<div class="muted" style="padding:12px">暂无数据表</div>`;

  const relByCol = new Map();
  if (activeTbl) {
    for (const r of relations) {
      if (r.from_table === activeTbl.name) relByCol.set(r.from_column, r);
    }
  }

  const isEditing = Boolean(studioState.schemaEditingDoc && activeTbl);
  const editDocBoxHtml = isEditing
    ? `<div class="schema-doc-editor">
        <div class="np-form-grid">
          <label class="np-field">
            <span class="np-field-label">表中文名</span>
            <input id="schema-edit-label" class="input" value="${esc(activeTbl.label || activeTbl.name)}" placeholder="如：正式馆藏库" />
          </label>
          <label class="np-field">
            <span class="np-field-label">业务用途说明</span>
            <input id="schema-edit-desc" class="input" value="${esc(activeTbl.description || "")}" placeholder="一句话说明这张表存什么数据" />
          </label>
        </div>
        <div class="row-gap" style="justify-content:space-between;margin-top:10px">
          <span class="muted" style="font-size:11.5px">下方表格的「中文说明」列也可直接填写，点击保存一次性持久化</span>
          <div class="row-gap">
            <button type="button" class="btn sm" id="btn-schema-cancel-doc">取消</button>
            <button type="button" class="btn sm primary" id="btn-schema-save-doc">保存表与列说明</button>
          </div>
        </div>
      </div>`
    : "";

  const colsHtml = activeTbl?.columns?.length
    ? `<div class="table-wrap"><table>
        <thead><tr><th>列名</th><th>类型</th><th>约束 / 关联</th><th>中文说明</th></tr></thead>
        <tbody>${activeTbl.columns
          .map((c) => {
            const isJson = (activeTbl.json_columns || []).includes(c.name) || /json/i.test(c.type || "");
            const isSecret = SENSITIVE_COL_RE.test(c.name);
            const rel = relByCol.get(c.name);
            const badges = [];
            if (c.pk) badges.push(`<span class="badge blue">PK</span>`);
            else if (c.nullable === false) badges.push(`<span class="badge gray">NOT NULL</span>`);
            if (rel) {
              badges.push(
                `<button type="button" class="badge ${rel.source === "foreign_key" ? "ok" : "blue"} schema-fk-jump" data-schema-jump="${esc(rel.to_table)}" title="点击跳转到关联表 ${esc(rel.to_table)}">${rel.source === "foreign_key" ? "FK" : "→"} ${esc(rel.to_table)}.${esc(rel.to_column)}</button>`
              );
            }
            if (isJson) badges.push(`<span class="badge ok">${/jsonb/i.test(c.type || "") ? "JSONB" : "JSON"}</span>`);
            if (isSecret) badges.push(`<span class="badge warn">脱敏</span>`);
            const note = activeTbl.column_notes?.[c.name] || "";
            const noteCell = isEditing
              ? `<input class="schema-col-note-input" data-col-note="${esc(c.name)}" value="${esc(note)}" placeholder="填写字段中文含义…" />`
              : note
              ? `<span>${esc(note)}</span>`
              : `<span class="muted">—</span>`;
            return `<tr>
              <td class="mono"><strong>${esc(c.name)}</strong></td>
              <td class="mono">${esc(c.type || "TEXT")}</td>
              <td><div class="row-gap" style="gap:4px">${badges.length ? badges.join("") : `<span class="muted">NULL</span>`}</div></td>
              <td style="font-family:var(--sans)">${noteCell}</td>
            </tr>`;
          })
          .join("")}</tbody>
      </table></div>`
    : `<div class="empty-state"><strong>尚未读取列元数据</strong>请确认数据库在线后点击左侧 ↻ 探查。</div>`;

  canvas.innerHTML = `
    <div class="db-padded">
      ${subBarHtml}
      <div class="db-schema-stats">
        <div class="db-schema-stat"><span class="muted">数据表</span><strong class="mono">${tables.length}</strong></div>
        <div class="db-schema-stat"><span class="muted">总记录数</span><strong class="mono">${fmtNum(totalRows)}</strong></div>
        <div class="db-schema-stat"><span class="muted">表关联关系</span><strong class="mono">${relations.length}</strong></div>
        <div class="db-schema-stat"><span class="muted">当前表列数</span><strong class="mono">${activeTbl?.columns?.length ?? "—"}</strong></div>
      </div>
      <div class="studio-schema-grid">
        <section class="card">
          <div class="card-head" style="margin-bottom:12px">
            <div><h3 style="margin:0">表数据量分布</h3><p class="section-description">按行数占比排序，点击任意表切到右侧列定义</p></div>
            <span class="muted mono" style="font-size:11px">${tables.length} 表</span>
          </div>
          <div class="studio-dist-list">${distHtml}</div>
        </section>
        <section class="card">
          <div class="card-head" style="margin-bottom:12px">
            <div>
              <h3 style="margin:0">列定义 · <span class="mono">${esc(activeTbl?.name || "—")}</span>${activeTbl?.label && activeTbl.label !== activeTbl.name ? ` <span class="badge blue" style="margin-left:6px">${esc(activeTbl.label)}</span>` : ""}</h3>
              <p class="section-description">${esc(activeTbl?.description || "物理列类型、主键、外键关系与中文说明")}</p>
            </div>
            ${activeTbl ? `<div class="row-gap">
              <button type="button" class="btn sm${isEditing ? " blue" : ""}" id="btn-schema-edit-doc">${isEditing ? "编辑中" : "✎ 编辑说明"}</button>
              ${src.category === "sql" ? `<button type="button" class="btn sm" id="btn-schema-gen-sql">生成 SQL</button><button type="button" class="btn sm primary" id="btn-schema-browse-tbl">查看数据 →</button>` : ""}
            </div>` : ""}
          </div>
          ${editDocBoxHtml}
          ${colsHtml}
        </section>
      </div>
    </div>`;

  canvas.querySelectorAll("[data-schema-sub]").forEach((btn) => {
    btn.onclick = () => {
      studioState.schemaSubView = btn.dataset.schemaSub;
      studioState.schemaEditingDoc = false;
      renderSchemaView();
    };
  });
  canvas.querySelectorAll("[data-schema-table]").forEach((btn) => {
    btn.onclick = () => {
      studioState.activeTable = btn.dataset.schemaTable;
      studioState.schemaEditingDoc = false;
      renderTableAndViewTree();
      renderSchemaView();
    };
  });
  canvas.querySelectorAll("[data-schema-jump]").forEach((btn) => {
    btn.onclick = () => {
      studioState.activeTable = btn.dataset.schemaJump;
      studioState.schemaEditingDoc = false;
      renderTableAndViewTree();
      renderSchemaView();
    };
  });
  canvas.querySelector("#btn-schema-edit-doc")?.addEventListener("click", () => {
    studioState.schemaEditingDoc = !studioState.schemaEditingDoc;
    renderSchemaView();
    if (studioState.schemaEditingDoc) {
      requestAnimationFrame(() => $("#schema-edit-label")?.focus());
    }
  });
  canvas.querySelector("#btn-schema-cancel-doc")?.addEventListener("click", () => {
    studioState.schemaEditingDoc = false;
    renderSchemaView();
  });
  canvas.querySelector("#btn-schema-save-doc")?.addEventListener("click", async () => {
    if (!state.activeProject || !activeTbl) return;
    const label = ($("#schema-edit-label")?.value || "").trim() || activeTbl.name;
    const description = ($("#schema-edit-desc")?.value || "").trim();
    const column_notes = {};
    canvas.querySelectorAll("[data-col-note]").forEach((inp) => {
      const v = inp.value.trim();
      if (v) column_notes[inp.dataset.colNote] = v;
    });
    const saveBtn = $("#btn-schema-save-doc");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/table-doc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ table: activeTbl.name, label, description, column_notes }),
      });
      // 同步更新内存中当前项目所有源的该表中文说明，左侧树立刻生效
      for (const s of studioState.sources) {
        const hit = (s.tables || []).find((t) => t.name === activeTbl.name);
        if (hit) {
          hit.label = res.table_doc.label;
          hit.description = res.table_doc.description;
          hit.column_notes = res.table_doc.columns || undefined;
        }
      }
      studioState.schemaEditingDoc = false;
      renderTableAndViewTree();
      renderSchemaView();
      toast(`已保存「${activeTbl.name}」的中文说明`);
    } catch (err) {
      toast(`保存失败：${err.message}`);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });
  canvas.querySelector("#btn-schema-browse-tbl")?.addEventListener("click", () => {
    if (activeTbl) {
      studioState.workMode = "data";
      runTableBrowse(activeTbl.name, 1);
    }
  });
  canvas.querySelector("#btn-schema-gen-sql")?.addEventListener("click", () => {
    if (!activeTbl) return;
    const cols = activeTbl.columns?.length
      ? activeTbl.columns.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(", ")
      : "*";
    $("#studio-sql-input").value = `SELECT ${cols}\nFROM "${activeTbl.name.replace(/"/g, '""')}"\nLIMIT 50;`;
    studioState.workMode = "sql";
    syncToolbarControls();
    runStudioSql();
  });
}

function renderDataResult(result) {
  const canvas = $("#studio-canvas");
  if (!result) {
    const src = getActiveSource();
    if (src && ["needs_env", "offline", "binding_only", "uninitialized"].includes(src.status)) {
      renderUnavailableState(src);
    } else {
      canvas.innerHTML = `<div class="empty-state"><strong>从左侧选择一张数据表</strong>或按 <code>Ctrl+K</code> 快速跳转任意数据库与数据表。</div>`;
    }
    return;
  }

  const rows = result.rows || [];
  const view = result.view || {};
  if (!rows.length) {
    canvas.innerHTML = `<div class="empty-state"><strong>暂无匹配记录</strong>当前表为空，或无符合筛选条件的记录。</div>`;
    return;
  }

  const cols = result.columns?.length ? result.columns : Object.keys(rows[0]);
  const colMetaMap = new Map((result.column_meta || []).map((c) => [c.name, c]));
  const titleField = view.title_field || cols.find((c) => /title|name|event_type|flow_id|reason|sku|model/i.test(c)) || cols[0];
  const subField = view.subtitle_field || cols.find((c) => c !== titleField && /id|site|source|provider|category|warehouse|target/i.test(c)) || cols[1];
  const statusField = view.status_field || cols.find((c) => /status|state|outcome/i.test(c));
  const timeField = view.time_field || cols.find((c) => /created_at|started_at|updated_at|time|date/i.test(c));
  const badgeField = view.badge_field || cols.find((c) => c !== statusField && /type|source|category|actor|auth_type/i.test(c));

  if (studioState.workMode === "sql" || studioState.layout === "table") {
    const prefKey = getCurrentGridPrefKey();
    const pref = getGridPref(prefKey);
    const hiddenSet = new Set(pref.hidden);
    let useCols = cols.filter((c) => !hiddenSet.has(c));
    if (!useCols.length) useCols = cols.slice(0, 12);
    // 宽表未手动定制时默认展示全部可横向滚动列（最多 24 列，避免极端超宽卡顿），其余可在「列 ▾」勾选
    if (pref.hidden.length === 0 && useCols.length > 24) {
      useCols = useCols.slice(0, 24);
    }
    syncColsPickerUi(cols);

    const canSort = studioState.workMode === "data" && studioState.activeItemType === "table";
    const rowStart = (studioState.page - 1) * studioState.limit;
    const wrap = document.createElement("div");
    wrap.className = "db-grid-wrap";

    const widthStyle = (c) => {
      const w = pref.widths[c];
      return w && w >= 60 && w <= 720 ? ` style="width:${w}px;min-width:${w}px;max-width:${w}px"` : "";
    };

    const headHtml = `<th class="col-idx" aria-label="行号">#</th>${useCols
      .map((c) => {
        const meta = colMetaMap.get(c);
        const sorted = canSort && studioState.sortCol === c;
        const arrow = sorted ? (studioState.sortDir === "ASC" ? " ↑" : " ↓") : "";
        return `<th class="${canSort ? "sortable" : ""}${sorted ? " sorted" : ""}" data-sort-col="${esc(c)}" data-col-name="${esc(c)}"${widthStyle(c)} title="${canSort ? `点击按 ${esc(c)} 排序 · 拖动右缘调整列宽` : `${esc(c)} · 拖动右缘调整列宽`}"><span>${esc(c)}</span>${meta?.pk ? `<em class="col-pk">PK</em>` : meta?.type ? `<em class="col-type">${esc(meta.type)}</em>` : ""}${arrow ? `<em class="col-sort-ico">${arrow}</em>` : ""}<span class="col-resizer" data-resize-col="${esc(c)}" aria-hidden="true"></span></th>`;
      })
      .join("")}`;

    wrap.innerHTML = `<table class="db-data-table"><thead><tr>${headHtml}</tr></thead><tbody></tbody></table>`;

    let justResizedCol = false;
    wrap.querySelectorAll(".col-resizer").forEach((handle) => {
      handle.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const colName = handle.dataset.resizeCol;
        const th = handle.closest("th");
        if (!th || !colName) return;
        const startX = e.clientX;
        const startW = Math.round(th.getBoundingClientRect().width);
        let finalW = startW;
        handle.classList.add("dragging");
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        const onMove = (ev) => {
          finalW = Math.max(70, Math.min(640, startW + Math.round(ev.clientX - startX)));
          th.style.width = `${finalW}px`;
          th.style.minWidth = `${finalW}px`;
          th.style.maxWidth = `${finalW}px`;
          wrap.querySelectorAll(`td[data-col="${CSS.escape(colName)}"]`).forEach((td) => {
            td.style.width = `${finalW}px`;
            td.style.minWidth = `${finalW}px`;
            td.style.maxWidth = `${finalW}px`;
          });
        };
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          handle.classList.remove("dragging");
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
          justResizedCol = true;
          setTimeout(() => { justResizedCol = false; }, 120);
          const curWidths = { ...getGridPref(prefKey).widths, [colName]: finalW };
          saveGridPref(prefKey, { widths: curWidths });
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    });

    if (canSort) {
      wrap.querySelectorAll("th[data-sort-col]").forEach((th) => {
        th.onclick = (e) => {
          if (justResizedCol || e.target.closest(".col-resizer")) return;
          const col = th.dataset.sortCol;
          if (studioState.sortCol === col) {
            if (studioState.sortDir === "DESC") studioState.sortDir = "ASC";
            else { studioState.sortCol = ""; studioState.sortDir = "DESC"; }
          } else {
            studioState.sortCol = col;
            studioState.sortDir = "DESC";
          }
          runTableBrowse(studioState.activeTable, 1);
        };
      });
    }

    const tbody = wrap.querySelector("tbody");
    // 单次批量字符串拼接 + 事件委托（消除每行独立 createElement 与数百个闭包监听）
    const trsHtml = rows
      .map((row, idx) => {
        const cellsHtml = useCols
          .map((c) => {
            const val = row[c];
            const html = formatCellHtml(c, val, {
              isStatus: c === statusField,
              isTime: c === timeField,
            });
            return `<td data-col="${esc(c)}"${widthStyle(c)} title="${esc(formatShortPlain(val))}（双击复制 · 右键更多）">${html}<button type="button" class="cell-copy-btn" data-copy-col="${esc(c)}" title="复制此格" aria-label="复制">⧉</button></td>`;
          })
          .join("");
        return `<tr class="clickable${idx === studioState.inspectedRowIndex ? " selected" : ""}" data-row-idx="${idx}"><td class="col-idx mono">${rowStart + idx + 1}</td>${cellsHtml}</tr>`;
      })
      .join("");
    tbody.innerHTML = trsHtml;

    tbody.onclick = (e) => {
      closeCellContextMenu();
      const tr = e.target.closest("tr[data-row-idx]");
      if (!tr) return;
      const idx = Number(tr.dataset.rowIdx);
      const row = rows[idx];
      if (!row) return;
      const copyBtn = e.target.closest(".cell-copy-btn");
      if (copyBtn) {
        e.stopPropagation();
        const colName = copyBtn.dataset.copyCol;
        const v = row[colName];
        const parsed = parseMaybeJson(v);
        copyText(parsed !== null ? JSON.stringify(parsed, null, 2) : (v ?? ""), ` ${colName}`);
        return;
      }
      const jsonPill = e.target.closest("[data-json-col]");
      const focusCol = jsonPill ? jsonPill.dataset.jsonCol : undefined;
      selectTableRow(idx, focusCol);
    };
    tbody.ondblclick = (e) => {
      const tr = e.target.closest("tr[data-row-idx]");
      const td = e.target.closest("td[data-col]");
      if (!tr || !td) return;
      const row = rows[Number(tr.dataset.rowIdx)];
      if (!row) return;
      const colName = td.dataset.col;
      const v = row[colName];
      const parsed = parseMaybeJson(v);
      copyText(parsed !== null ? JSON.stringify(parsed, null, 2) : (v ?? ""), ` ${colName}`);
    };
    tbody.oncontextmenu = (e) => {
      const tr = e.target.closest("tr[data-row-idx]");
      const td = e.target.closest("td[data-col]");
      if (!tr || !td) return;
      const row = rows[Number(tr.dataset.rowIdx)];
      if (!row) return;
      openCellContextMenu(e, row, td.dataset.col, cols);
    };

    canvas.textContent = "";
    canvas.append(wrap);
    return;
  }
  syncColsPickerUi([]);

  if (studioState.layout === "timeline") {
    const pad = document.createElement("div");
    pad.className = "db-padded";
    const list = document.createElement("div");
    list.className = "studio-timeline";
    list.innerHTML = rows
      .map((row, idx) => {
        const statusVal = statusField ? row[statusField] : "";
        const badgeVal = badgeField ? row[badgeField] : "";
        return `<article class="studio-tl-item" data-row-idx="${idx}">
          <div class="studio-tl-time mono">${esc(fmtTime(timeField ? row[timeField] : "") || "—")}</div>
          <div class="studio-tl-body">
            <div class="row-gap" style="justify-content:space-between">
              <strong>${esc(formatShortPlain(row[titleField] ?? "未命名记录"))}</strong>
              <div class="row-gap">
                ${badgeVal ? `<span class="badge gray">${esc(formatShortPlain(badgeVal))}</span>` : ""}
                ${statusVal ? `<span class="badge ${statusTone(statusVal)}">${esc(formatShortPlain(statusVal))}</span>` : ""}
              </div>
            </div>
            ${subField && row[subField] != null && row[subField] !== "" ? `<div class="muted mono" style="margin-top:4px">${esc(formatShortPlain(row[subField]))}</div>` : ""}
            ${row.error ? `<div class="studio-err-line">${esc(row.error)}</div>` : ""}
          </div>
        </article>`;
      })
      .join("");
    list.onclick = (e) => {
      const item = e.target.closest("[data-row-idx]");
      if (item) selectTableRow(Number(item.dataset.rowIdx));
    };
    pad.append(list);
    canvas.textContent = "";
    canvas.append(pad);
    return;
  }

  // Cards layout（单次拼接 + 事件委托）
  const pad = document.createElement("div");
  pad.className = "db-padded";
  const grid = document.createElement("div");
  grid.className = "studio-cards";
  grid.innerHTML = rows
    .map((row, idx) => {
      const statusVal = statusField ? row[statusField] : "";
      const badgeVal = badgeField ? row[badgeField] : "";
      const metaEntries = cols
        .filter((c) => c !== titleField && c !== subField && c !== statusField && c !== badgeField && c !== timeField && !/^data$/i.test(c))
        .filter((c) => row[c] !== null && row[c] !== undefined && row[c] !== "")
        .slice(0, 4);

      return `<article class="studio-card" data-row-idx="${idx}">
        <div class="row-gap" style="justify-content:space-between;align-items:flex-start;flex-wrap:nowrap">
          <strong class="studio-card-title">${esc(formatShortPlain(row[titleField] ?? "未命名记录"))}</strong>
          ${statusVal ? `<span class="badge ${statusTone(statusVal)}">${esc(formatShortPlain(statusVal))}</span>` : badgeVal ? `<span class="badge blue">${esc(formatShortPlain(badgeVal))}</span>` : ""}
        </div>
        ${subField && row[subField] != null && row[subField] !== "" ? `<div class="muted mono studio-card-sub">${esc(formatShortPlain(row[subField]))}</div>` : ""}
        ${metaEntries.length ? `<div class="studio-card-meta">${metaEntries.map((c) => `<span><em>${esc(c)}</em> ${esc(formatShortPlain(row[c]))}</span>`).join("")}</div>` : ""}
        ${row.error ? `<div class="studio-err-line">${esc(row.error)}</div>` : ""}
        <div class="studio-card-foot">
          <span class="muted mono">${esc(fmtTime(timeField ? row[timeField] : "") || "—")}</span>
          <span class="muted">详情 →</span>
        </div>
      </article>`;
    })
    .join("");
  grid.onclick = (e) => {
    const card = e.target.closest("[data-row-idx]");
    if (card) selectTableRow(Number(card.dataset.rowIdx));
  };
  pad.append(grid);
  canvas.textContent = "";
  canvas.append(pad);
}

/* ==================== RECORD INSPECTOR (KEYBOARD STEPPING + JSON HIGHLIGHT) ==================== */

function selectTableRow(idx, focusCol) {
  const rows = studioState.lastResult?.rows || [];
  if (idx < 0 || idx >= rows.length) return;
  studioState.inspectedRowIndex = idx;
  const tbody = document.querySelector(".db-data-table tbody");
  if (tbody) {
    tbody.querySelectorAll("tr.selected").forEach((r) => r.classList.remove("selected"));
    const targetTr = tbody.querySelector(`tr[data-row-idx="${idx}"]`);
    if (targetTr) {
      targetTr.classList.add("selected");
      targetTr.scrollIntoView({ block: "nearest" });
    }
  }
  openInspector(rows[idx], focusCol);
}

function getActiveTableColumnsMeta() {
  const fromResult = studioState.lastResult?.column_meta;
  if (Array.isArray(fromResult) && fromResult.length) return fromResult;
  const src = getActiveSource();
  const tbl = src?.tables?.find((t) => t.name === studioState.activeTable);
  return tbl?.columns || [];
}

function getRowPkPayload(row) {
  const cols = getActiveTableColumnsMeta();
  const pkCols = cols.filter((c) => c.pk).map((c) => c.name);
  const pk = {};
  for (const col of pkCols) {
    if (row && col in row) pk[col] = row[col];
  }
  return { pkCols, pk };
}

function computeEditChanges() {
  const changes = {};
  const cols = getActiveTableColumnsMeta();
  const colMap = new Map(cols.map((c) => [c.name, c]));
  for (const [k, val] of Object.entries(studioState.editDraft)) {
    const meta = colMap.get(k);
    if (!studioState.inspectorCreateMode && meta?.pk) continue;
    const orig = studioState.editOriginal[k];
    if (orig === "[已脱敏]") {
      // 脱敏字段只有用户主动输入非空值才算修改
      if (val !== "" && val !== null && val !== undefined && val !== "[已脱敏]") {
        changes[k] = val;
      }
      continue;
    }
    if (studioState.inspectorCreateMode) {
      if (val !== "" && val !== undefined) changes[k] = val;
    } else if (val !== orig) {
      changes[k] = val;
    }
  }
  return changes;
}

function syncInspectorEditFooter() {
  const bar = $("#studio-inspector-edit-bar");
  const saveBtn = $("#btn-mut-save");
  const delBtn = $("#btn-mut-delete");
  const resetBtn = $("#btn-mut-reset");
  const previewBox = $("#studio-mut-preview");
  const errEl = $("#studio-mut-err");
  if (!bar) return;

  const canShow = Boolean(
    studioState.editUnlocked &&
      studioState.workMode === "data" &&
      studioState.activeItemType === "table" &&
      studioState.activeTable &&
      studioState.inspectorMode === "fields"
  );
  bar.hidden = !canShow;
  if (!canShow) return;

  const changes = computeEditChanges();
  const changeCount = Object.keys(changes).length;
  const { pkCols } = getRowPkPayload(studioState.inspectedRow);

  if (studioState.inspectorCreateMode) {
    delBtn.hidden = true;
    resetBtn.textContent = "清空";
    saveBtn.textContent = changeCount > 0 ? `预览并新增 (${changeCount} 列)` : "预览并新增";
    saveBtn.disabled = changeCount === 0;
  } else {
    delBtn.hidden = false;
    delBtn.disabled = pkCols.length === 0;
    delBtn.title = pkCols.length === 0 ? "该表无主键，禁止单行删除" : "预览并删除此行";
    resetBtn.textContent = "重置";
    saveBtn.textContent = changeCount > 0 ? `预览并保存 (${changeCount} 处)` : "预览并保存";
    saveBtn.disabled = changeCount === 0 || pkCols.length === 0;
    if (pkCols.length === 0 && errEl) {
      errEl.textContent = "该表没有主键，只读模式下可查看，但拒绝单行更新/删除以防误改多行。";
      errEl.hidden = false;
    }
  }

  if (!studioState.pendingMutation && previewBox) {
    previewBox.hidden = true;
  }
}

function renderInspectorFields(row, focusCol) {
  const fieldsBox = $("#studio-inspector-fields");
  fieldsBox.textContent = "";
  studioState.editDraft = {};
  studioState.editOriginal = {};
  studioState.pendingMutation = null;
  if ($("#studio-mut-preview")) $("#studio-mut-preview").hidden = true;
  if ($("#studio-mut-err")) $("#studio-mut-err").hidden = true;

  const colsMeta = getActiveTableColumnsMeta();
  const colMap = new Map(colsMeta.map((c) => [c.name, c]));
  const isEdit = Boolean(
    studioState.editUnlocked &&
      studioState.workMode === "data" &&
      studioState.activeItemType === "table" &&
      studioState.activeTable
  );

  const entries = studioState.inspectorCreateMode
    ? colsMeta.map((c) => [c.name, ""])
    : Object.entries(row || {});

  let focusEl = null;
  for (const [k, rawVal] of entries) {
    const meta = colMap.get(k);
    const parsed = parseMaybeJson(rawVal);
    const displayVal = parsed !== null ? parsed : rawVal;
    const isObj = displayVal !== null && typeof displayVal === "object";
    const origStr =
      rawVal === null || rawVal === undefined
        ? null
        : isObj
        ? JSON.stringify(displayVal, null, 2)
        : String(rawVal);

    studioState.editOriginal[k] = origStr;
    studioState.editDraft[k] = origStr === "[已脱敏]" ? "" : origStr;

    const item = document.createElement("div");
    item.className = `studio-field-item${focusCol === k ? " focused" : ""}`;

    if (isEdit) {
      const isPkLocked = Boolean(!studioState.inspectorCreateMode && meta?.pk);
      const isRedacted = origStr === "[已脱敏]";
      const isLong = isObj || (typeof origStr === "string" && origStr.length > 68) || /json|body|content|text|desc/i.test(k);
      const isNull = studioState.editDraft[k] === null;
      const pkBadge = meta?.pk ? `<span class="badge blue" style="font-size:9.5px;padding:0 5px">PK</span>` : "";
      const typeTag = meta?.type ? `<span class="muted mono" style="font-size:10px">${esc(meta.type)}</span>` : "";
      const nullBtnHtml =
        !isPkLocked && meta?.nullable !== false
          ? `<button type="button" class="studio-field-null-btn${isNull ? " active" : ""}" data-null-col="${esc(k)}">NULL</button>`
          : "";

      const placeholder = isRedacted
        ? "已脱敏保护 · 留空保持原值不变"
        : studioState.inspectorCreateMode && meta?.pk && /INT/i.test(meta.type || "")
        ? "自增主键可留空"
        : isNull
        ? "NULL"
        : "";

      const controlHtml = isLong
        ? `<textarea class="studio-field-edit-input studio-field-edit-ta" data-edit-col="${esc(k)}" ${isPkLocked ? "disabled" : ""} placeholder="${esc(placeholder)}">${esc(isNull || isRedacted ? "" : studioState.editDraft[k] ?? "")}</textarea>`
        : `<input class="studio-field-edit-input" data-edit-col="${esc(k)}" ${isPkLocked ? "disabled" : ""} placeholder="${esc(placeholder)}" value="${esc(isNull || isRedacted ? "" : studioState.editDraft[k] ?? "")}" />`;

      item.innerHTML = `
        <div class="studio-field-head">
          <span class="row-gap" style="gap:5px"><span class="studio-field-key mono">${esc(k)}</span>${pkBadge}${typeTag}</span>
          <span class="row-gap" style="gap:4px">${nullBtnHtml}</span>
        </div>
        ${controlHtml}`;

      const inputEl = item.querySelector("[data-edit-col]");
      const nullBtn = item.querySelector("[data-null-col]");
      const markDirty = () => {
        const changed =
          studioState.inspectorCreateMode
            ? studioState.editDraft[k] !== "" && studioState.editDraft[k] !== undefined
            : origStr === "[已脱敏]"
            ? Boolean(studioState.editDraft[k])
            : studioState.editDraft[k] !== origStr;
        item.classList.toggle("dirty", changed);
        studioState.pendingMutation = null;
        if ($("#studio-mut-preview")) $("#studio-mut-preview").hidden = true;
        if ($("#studio-mut-err")) $("#studio-mut-err").hidden = true;
        syncInspectorEditFooter();
      };
      if (inputEl) {
        inputEl.oninput = () => {
          studioState.editDraft[k] = inputEl.value;
          if (nullBtn) nullBtn.classList.remove("active");
          markDirty();
        };
      }
      if (nullBtn) {
        nullBtn.onclick = () => {
          const nextNull = !nullBtn.classList.contains("active");
          nullBtn.classList.toggle("active", nextNull);
          if (nextNull) {
            studioState.editDraft[k] = null;
            if (inputEl) {
              inputEl.value = "";
              inputEl.placeholder = "NULL";
            }
          } else {
            studioState.editDraft[k] = "";
            if (inputEl) inputEl.placeholder = "";
          }
          markDirty();
        };
      }
    } else {
      const bodyHtml = isObj
        ? `<pre class="studio-field-json">${highlightJsonHtml(displayVal)}</pre>`
        : `<div class="studio-field-val">${formatCellHtml(k, displayVal, {
            isStatus: /status|state|outcome/i.test(k),
            isTime: /_at$|time|date/i.test(k),
            clickableLink: true,
          })}</div>`;
      item.innerHTML = `
        <div class="studio-field-head">
          <span class="studio-field-key mono">${esc(k)}</span>
          <button type="button" class="field-copy-btn" title="复制字段值" aria-label="复制字段">⧉</button>
        </div>
        ${bodyHtml}`;
      item.querySelector(".field-copy-btn").onclick = () => {
        copyText(isObj ? JSON.stringify(displayVal, null, 2) : (displayVal ?? ""), ` ${k}`);
      };
    }

    fieldsBox.append(item);
    if (focusCol === k) focusEl = item;
  }

  syncInspectorEditFooter();
  if (focusEl) focusEl.scrollIntoView({ block: "center", behavior: "smooth" });
}

function openCreateRowInspector() {
  if (!studioState.editUnlocked || !studioState.activeTable) return;
  const cols = getActiveTableColumnsMeta();
  if (!cols.length) return toast("尚未读取该表的列定义，无法新增记录");
  studioState.inspectorCreateMode = true;
  studioState.inspectedRow = null;
  studioState.inspectedRowIndex = -1;
  studioState.inspectorMode = "fields";
  const drawer = $("#studio-inspector");
  $("#studio-inspector-title").textContent = `新增记录 · ${studioState.activeTable}`;
  if ($("#studio-inspector-pos")) {
    $("#studio-inspector-pos").textContent = "填写字段后先预览参数化 SQL 再确认插入";
  }
  if ($("#btn-studio-row-prev")) $("#btn-studio-row-prev").disabled = true;
  if ($("#btn-studio-row-next")) $("#btn-studio-row-next").disabled = true;
  $("#studio-inspector-json").textContent = "{}";
  renderInspectorFields(null);
  applyInspectorMode();
  drawer.hidden = false;
  requestAnimationFrame(() => drawer.querySelector(".studio-field-edit-input:not(:disabled)")?.focus());
}

function openInspector(row, focusCol) {
  studioState.inspectorCreateMode = false;
  studioState.inspectedRow = row;
  const rows = studioState.lastResult?.rows || [];
  const idx = studioState.inspectedRowIndex;
  const drawer = $("#studio-inspector");
  const titleEl = $("#studio-inspector-title");
  const posEl = $("#studio-inspector-pos");
  const jsonPre = $("#studio-inspector-json");

  const guessTitle = row.title || row.name || row.id || "记录详情";
  titleEl.textContent = String(guessTitle).slice(0, 48);
  if (posEl) {
    posEl.textContent = idx >= 0 ? `第 ${idx + 1} / ${rows.length} 条 · ↑/↓ 切换 · Esc 关闭` : "敏感字段已脱敏";
  }
  const prevBtn = $("#btn-studio-row-prev");
  const nextBtn = $("#btn-studio-row-next");
  if (prevBtn) prevBtn.disabled = idx <= 0;
  if (nextBtn) nextBtn.disabled = idx < 0 || idx >= rows.length - 1;

  const pretty = {};
  for (const [k, v] of Object.entries(row)) {
    const parsed = parseMaybeJson(v);
    pretty[k] = parsed !== null ? parsed : v;
  }
  jsonPre.innerHTML = highlightJsonHtml(pretty);

  if (focusCol) studioState.inspectorMode = "fields";
  applyInspectorMode();
  renderInspectorFields(row, focusCol);
  drawer.hidden = false;
}

function applyInspectorMode() {
  const isJson = studioState.inspectorMode === "json";
  $("#studio-inspector-fields").hidden = isJson;
  $("#studio-inspector-json").hidden = !isJson;
  document.querySelectorAll("[data-inspector-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.inspectorMode === studioState.inspectorMode);
  });
  syncInspectorEditFooter();
}

function toggleStudioEditLock() {
  const src = getActiveSource();
  if (!src || src.category !== "sql") {
    return toast("HTTP API 源不支持直接修改 SQL 行");
  }
  studioState.editUnlocked = !studioState.editUnlocked;
  studioState.pendingMutation = null;
  if (!studioState.editUnlocked && studioState.inspectorCreateMode) {
    studioState.inspectorCreateMode = false;
    $("#studio-inspector").hidden = true;
  }
  syncToolbarControls();
  if (!$("#studio-inspector").hidden && studioState.inspectedRow) {
    renderInspectorFields(studioState.inspectedRow);
  }
  toast(studioState.editUnlocked ? "已解锁当前表编辑（提交前可预览参数化 SQL）" : "已恢复只读保护");
}

async function requestMutationPreview(action) {
  if (!state.activeProject || !studioState.activeSourceId || !studioState.activeTable) return;
  const errEl = $("#studio-mut-err");
  const previewBox = $("#studio-mut-preview");
  if (errEl) errEl.hidden = true;

  let endpoint = "";
  let payload = {};
  if (action === "insert") {
    const values = computeEditChanges();
    if (!Object.keys(values).length) return;
    endpoint = `/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/row/insert`;
    payload = { source_id: studioState.activeSourceId, table: studioState.activeTable, values };
  } else if (action === "update") {
    const { pk } = getRowPkPayload(studioState.inspectedRow);
    const changes = computeEditChanges();
    if (!Object.keys(changes).length) return;
    endpoint = `/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/row/update`;
    payload = { source_id: studioState.activeSourceId, table: studioState.activeTable, pk, changes };
  } else if (action === "delete") {
    const { pk } = getRowPkPayload(studioState.inspectedRow);
    endpoint = `/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/row/delete`;
    payload = { source_id: studioState.activeSourceId, table: studioState.activeTable, pk, confirm: true };
  }

  try {
    const res = await api(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, dry_run: true }),
    });
    studioState.pendingMutation = { action, endpoint, payload };
    previewBox.className = `db-mut-preview${action === "delete" ? " danger" : ""}`;
    $("#studio-mut-preview-title").textContent =
      action === "delete"
        ? "确认执行以下删除 SQL"
        : action === "insert"
        ? "确认执行以下新增 SQL"
        : "确认执行以下更新 SQL";
    $("#studio-mut-preview-meta").textContent = `${res.engine_label} · ${res.params_count} 参数`;
    $("#studio-mut-preview-sql").textContent = res.sql;
    const confirmBtn = $("#btn-mut-confirm");
    confirmBtn.className = action === "delete" ? "btn sm danger" : "btn sm primary";
    confirmBtn.textContent = action === "delete" ? "确认删除" : action === "insert" ? "确认新增" : "确认保存";
    previewBox.hidden = false;
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  }
}

async function confirmPendingMutation() {
  const pending = studioState.pendingMutation;
  if (!pending) return;
  const errEl = $("#studio-mut-err");
  const confirmBtn = $("#btn-mut-confirm");
  if (errEl) errEl.hidden = true;
  confirmBtn.disabled = true;
  try {
    const res = await api(pending.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...pending.payload, dry_run: false }),
    });
    studioState.pendingMutation = null;
    $("#studio-mut-preview").hidden = true;
    clearClientQueryCache();
    const msg =
      pending.action === "delete"
        ? `已删除记录（影响 ${res.affected_rows} 行 · ${res.duration_ms} ms）`
        : pending.action === "insert"
        ? `已新增记录（影响 ${res.affected_rows} 行 · ${res.duration_ms} ms）`
        : `已保存修改（影响 ${res.affected_rows} 行 · ${res.duration_ms} ms）`;
    toast(msg);
    studioState.inspectorCreateMode = false;
    $("#studio-inspector").hidden = true;
    await runTableBrowse(studioState.activeTable, studioState.page || 1, { forceRefresh: true });
    inspectCurrentSource(false, true);
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  } finally {
    confirmBtn.disabled = false;
  }
}

/* ==================== MULTI-DB COMPARISON (DELTA + DIFF FILTER) ==================== */

function renderComparisonContent() {
  const res = studioState.lastCompareData;
  const canvas = $("#studio-canvas");
  if (!res) return;

  const sources = res.sources || [];
  const allTables = res.tables || [];
  const tables = studioState.compareOnlyDiff ? allTables.filter((t) => t.consistent === false) : allTables;
  const diffCount = allTables.filter((t) => t.consistent === false).length;
  $("#studio-meta").textContent = `${sources.length} 个 SQL 源 · ${allTables.length} 张表 · ${diffCount ? `${diffCount} 张有差异` : "在线库完全一致"}`;

  const baseSrc = sources.find((s) => s.total_rows !== null) || sources[0];

  const summaryHtml = `<div class="studio-compare-summary">${sources
    .map((s) => {
      const st = shortSourceStatus(s);
      return `<button type="button" class="studio-compare-pill" data-engine="${esc(s.kind)}" data-jump-src="${esc(s.id)}">
        <div class="row-gap" style="justify-content:space-between;flex-wrap:nowrap">
          <span class="engine-chip" data-engine="${esc(s.kind)}">${esc(shortEngineTag(s.kind))}</span>
          <span class="badge ${st.cls}">${esc(st.text)}</span>
        </div>
        <strong class="cmp-pill-name">${esc(shortSourceName(s))}</strong>
        <span class="muted mono">${s.table_count} 表${s.latency_ms != null ? ` · ${s.latency_ms}ms` : ""}</span>
      </button>`;
    })
    .join("")}</div>`;

  const rowsHtml = tables
    .map((t) => {
      const vals = sources.map((s) => t.counts[s.id]);
      const maxVal = Math.max(1, ...vals.filter((v) => typeof v === "number"));
      const baseVal = baseSrc ? t.counts[baseSrc.id] : null;
      const cells = sources
        .map((s) => {
          const v = t.counts[s.id];
          if (v === null || v === undefined) return `<td class="muted">—</td>`;
          const pct = v > 0 ? Math.max(6, Math.round((v / maxVal) * 100)) : 0;
          const delta = baseSrc && s.id !== baseSrc.id && typeof baseVal === "number" ? v - baseVal : 0;
          const deltaBadge =
            delta > 0
              ? `<span class="cmp-delta pos">+${delta}</span>`
              : delta < 0
              ? `<span class="cmp-delta neg">${delta}</span>`
              : "";
          return `<td class="clickable" data-jump-src="${esc(s.id)}" data-jump-tbl="${esc(t.name)}" title="点击进入 ${esc(s.label)} 查看 ${esc(t.name)}">
            <div class="studio-cmp-cell">
              <span class="mono">${fmtNum(v)}</span>
              ${deltaBadge}
              <span class="studio-mini-track"><span class="studio-mini-fill" data-engine="${esc(s.kind)}" style="width:${pct}%"></span></span>
            </div>
          </td>`;
        })
        .join("");
      const badge =
        t.consistent === true
          ? `<span class="badge ok">一致</span>`
          : t.consistent === false
          ? `<span class="badge warn">有差异</span>`
          : `<span class="badge gray">单源</span>`;
      return `<tr>
        <td><strong class="mono">${esc(t.name)}</strong>${t.label && t.label !== t.name ? `<span class="muted" style="margin-left:6px;font-size:11px">${esc(t.label)}</span>` : ""}</td>
        ${cells}
        <td>${badge}</td>
      </tr>`;
    })
    .join("");

  canvas.innerHTML = `
    <div class="db-padded">
      <div class="row-gap" style="justify-content:space-between;margin-bottom:12px">
        <div class="db-seg">
          <button type="button" class="db-seg-btn${!studioState.compareOnlyDiff ? " active" : ""}" data-cmp-filter="all">全部表 (${allTables.length})</button>
          <button type="button" class="db-seg-btn${studioState.compareOnlyDiff ? " active" : ""}" data-cmp-filter="diff">仅看有差异 (${diffCount})</button>
        </div>
        <div class="row-gap">
          <span class="muted" style="font-size:11.5px">点击任意单元格直达数据表</span>
          ${sources.length >= 2 ? `<button type="button" class="btn sm primary" id="btn-open-migrate-wizard">⇄ 跨库迁移数据</button>` : ""}
        </div>
      </div>
      ${summaryHtml}
      <div class="card studio-table-card" style="margin-top:14px">
        <div class="table-wrap">
          <table>
            <thead><tr><th>数据表</th>${sources.map((s) => `<th title="${esc(s.label)}"><span class="db-eng-dot" data-engine="${esc(s.kind)}" style="display:inline-block;margin-right:5px;vertical-align:middle"></span>${esc(shortSourceName(s))}</th>`).join("")}<th>状态</th></tr></thead>
            <tbody>${rowsHtml || `<tr><td colspan="${sources.length + 2}" class="muted" style="text-align:center;padding:24px">${studioState.compareOnlyDiff ? "所有在线数据库表行数完全一致！" : "暂无数据表"}</td></tr>`}</tbody>
          </table>
        </div>
      </div>
    </div>`;

  canvas.querySelectorAll("[data-cmp-filter]").forEach((btn) => {
    btn.onclick = () => {
      studioState.compareOnlyDiff = btn.dataset.cmpFilter === "diff";
      renderComparisonContent();
    };
  });
  canvas.querySelectorAll("[data-jump-src]").forEach((el) => {
    el.onclick = () => {
      const sid = el.dataset.jumpSrc;
      const tbl = el.dataset.jumpTbl;
      studioState.workMode = "data";
      selectSource(sid, tbl ? { table: tbl } : {});
    };
  });
  canvas.querySelector("#btn-open-migrate-wizard")?.addEventListener("click", () => openMigrateWizard());
}

async function openComparisonView(forceRefresh = false) {
  if (!state.activeProject) return;
  const rev = ++studioState.revision;
  studioState.workMode = "compare";
  studioState.inspectedRowIndex = -1;
  $("#studio-inspector").hidden = true;
  touchTab({ key: "compare", engine: "postgres", title: "多库行数对比", subtitle: "", workMode: "compare" });
  renderSourceList();
  renderTableAndViewTree();
  syncToolbarControls();
  updatePager();

  $("#studio-active-name").textContent = "多数据库表行数一致性对比";
  if (!forceRefresh && studioState.lastCompareData && studioState.lastCompareData.project_id === state.activeProject.id) {
    renderComparisonContent();
  } else {
    $("#studio-meta").textContent = "正在并发探查全部 SQL 引擎…";
    renderTableSkeleton();
  }

  try {
    const qs = forceRefresh ? "?refresh=1" : "";
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/compare${qs}`);
    if (rev !== studioState.revision) return;
    studioState.lastCompareData = res;
    renderComparisonContent();
  } catch (err) {
    if (rev !== studioState.revision) return;
    $("#studio-meta").textContent = `对比失败`;
    $("#studio-canvas").innerHTML = `<div class="empty-state"><strong>对比失败</strong>${esc(err.message)}</div>`;
  }
}

/* ==================== QUERIES & SOURCE SELECTION ==================== */

function renderQueryErrorCard(title, errMsg, onRetry) {
  const canvas = $("#studio-canvas");
  const isNetworkDown = /failed to fetch|networkerror|load failed|abort/i.test(String(errMsg || ""));
  const friendlyMsg = isNetworkDown
    ? "无法连接到本地 Cockpit 服务（服务可能已停止或正在重启）。请确认终端中的 pnpm nicepro cockpit 正在运行后点击重试。"
    : String(errMsg || "未知错误");
  const src = getActiveSource();
  const readyAlternative = studioState.sources.find(
    (s) => s.id !== studioState.activeSourceId && (s.status === "online" || s.status === "ready")
  );
  canvas.innerHTML = `
    <div class="db-state-center">
      <div class="db-state-card" data-engine="${esc(src?.kind || "sqlite")}">
        <div class="row-gap" style="justify-content:space-between">
          <span class="engine-chip" data-engine="${esc(src?.kind || "sqlite")}">${esc(src?.engine_label || "数据源")}</span>
          <span class="badge err">${isNetworkDown ? "连接中断" : "读取异常"}</span>
        </div>
        <h2>${esc(title)}</h2>
        <p class="muted" style="line-height:1.7">${esc(friendlyMsg)}</p>
        <div class="row-gap" style="margin-top:4px">
          <button type="button" class="btn sm primary" id="btn-err-retry">重试查询</button>
          <button type="button" class="btn sm" id="btn-err-inspect">重新探查连接</button>
          ${readyAlternative ? `<button type="button" class="btn sm" id="btn-err-switch-alt">切到可用库：${esc(shortSourceName(readyAlternative))}</button>` : ""}
        </div>
      </div>
    </div>`;
  canvas.querySelector("#btn-err-retry")?.addEventListener("click", () => onRetry());
  canvas.querySelector("#btn-err-inspect")?.addEventListener("click", () => {
    if (src) selectSource(src.id, { forceInspect: true });
  });
  canvas.querySelector("#btn-err-switch-alt")?.addEventListener("click", () => {
    if (readyAlternative) selectSource(readyAlternative.id);
  });
}

export async function runTableBrowse(tableName, page = 1, opts = {}) {
  if (!state.activeProject || !studioState.activeSourceId) return;
  const projId = state.activeProject.id;
  const sourceId = studioState.activeSourceId;
  const src = getActiveSource();
  if (src && ["needs_env", "binding_only", "uninitialized"].includes(src.status)) {
    studioState.workMode = "data";
    studioState.activeItemType = "table";
    studioState.activeTable = tableName;
    renderTableAndViewTree();
    syncToolbarControls();
    $("#studio-active-name").textContent = tableName;
    $("#studio-meta").textContent = src.status_text;
    renderUnavailableState(src);
    return;
  }
  const rev = ++studioState.revision;
  if (studioState.activeTable && studioState.activeTable !== tableName) {
    studioState.editUnlocked = false;
    studioState.inspectorCreateMode = false;
    studioState.pendingMutation = null;
  }
  studioState.workMode = "data";
  studioState.activeItemType = "table";
  studioState.activeTable = tableName;
  studioState.activeViewId = "";
  studioState.page = page;
  studioState.inspectedRowIndex = -1;
  $("#studio-inspector").hidden = true;

  if (src) {
    touchTab({
      key: `tbl:${src.id}:${tableName}`,
      engine: src.kind,
      title: tableName,
      subtitle: shortSourceName(src),
      sourceId: src.id,
      itemType: "table",
      table: tableName,
      workMode: "data",
    });
  }

  renderSourceList();
  renderTableAndViewTree();
  syncToolbarControls();

  const tblMeta = src?.tables?.find((t) => t.name === tableName);
  const labelPart = tblMeta?.label && tblMeta.label !== tableName ? `${tblMeta.label} · ` : "";
  const sortPart = studioState.sortCol ? ` · 按 ${studioState.sortCol} ${studioState.sortDir === "ASC" ? "↑" : "↓"}` : "";
  const searchVal = $("#studio-search").value.trim();
  const cacheKey = makeTableCacheKey(
    projId,
    sourceId,
    tableName,
    page,
    studioState.limit,
    studioState.sortCol,
    studioState.sortCol ? studioState.sortDir : "DESC",
    searchVal
  );

  $("#studio-active-name").textContent = tableName;

  // 命中客户端 LRU 缓存 → 0ms 秒开（若超过 10s 静默后台回源刷新 SWR）
  const hit = !opts.forceRefresh ? lruGet(cacheKey) : null;
  if (hit) {
    const res = hit.data;
    studioState.lastResult = res;
    studioState.total = res.total || 0;
    updatePager();
    renderDataResult(res);
    $("#studio-meta").textContent = `${labelPart}${fmtNum(res.total)} 行 · 0ms 缓存${sortPart}`;
    if (!hit.stale) return;
  } else {
    $("#studio-meta").textContent = `${labelPart}加载中…`;
    renderTableSkeleton();
  }

  const signal = nextQueryAbortSignal();
  try {
    const res = await api(`/api/projects/${encodeURIComponent(projId)}/studio/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        source_id: sourceId,
        table: tableName,
        page,
        limit: studioState.limit,
        search: searchVal,
        sort: studioState.sortCol || undefined,
        dir: studioState.sortCol ? studioState.sortDir : undefined,
      }),
    });
    lruSet(cacheKey, res);
    if (rev !== studioState.revision) return;
    studioState.lastResult = res;
    studioState.total = res.total || 0;
    updatePager();
    renderDataResult(res);
    $("#studio-meta").textContent = `${labelPart}${fmtNum(res.total)} 行 · ${res.duration_ms} ms${sortPart}`;
  } catch (err) {
    if (isAbortErr(err) || rev !== studioState.revision) return;
    if (hit) return; // 静默 SWR 失败时保留已显示的缓存数据
    studioState.lastResult = null;
    studioState.total = 0;
    updatePager();
    $("#studio-meta").textContent = `暂不可读取`;
    renderQueryErrorCard(`表 ${tableName} 暂不可读取`, err.message, () => runTableBrowse(tableName, page, { forceRefresh: true }));
  }
}

export async function runStudioView(viewId, opts = {}) {
  if (!state.activeProject) return;
  const projId = state.activeProject.id;
  const rev = ++studioState.revision;
  studioState.editUnlocked = false;
  studioState.inspectorCreateMode = false;
  studioState.pendingMutation = null;
  studioState.workMode = "data";
  studioState.activeItemType = "view";
  studioState.activeViewId = viewId;
  studioState.activeTable = "";
  studioState.total = 0;
  studioState.inspectedRowIndex = -1;
  $("#studio-inspector").hidden = true;
  updatePager();

  const src = getActiveSource();
  const viewCfg = src?.views?.find((v) => v.id === viewId) || studioState.overview?.views?.find((v) => v.id === viewId);
  const sourceId = studioState.activeSourceId || viewCfg?.source_id || "";
  if (viewCfg?.layout && !studioState.userLockedLayout) {
    studioState.layout = viewCfg.layout;
  }
  if (src) {
    touchTab({
      key: `view:${src.id}:${viewId}`,
      engine: src.kind,
      title: viewCfg?.title || viewId,
      subtitle: shortSourceName(src),
      sourceId: src.id,
      itemType: "view",
      viewId,
      workMode: "data",
    });
  }
  renderSourceList();
  renderTableAndViewTree();
  syncToolbarControls();

  const searchVal = $("#studio-search").value.trim();
  const cacheKey = makeViewCacheKey(projId, sourceId, viewId, searchVal);
  $("#studio-active-name").textContent = viewCfg?.title || viewId;

  const hit = !opts.forceRefresh ? lruGet(cacheKey) : null;
  if (hit) {
    studioState.lastResult = hit.data;
    renderDataResult(hit.data);
    $("#studio-meta").textContent = `${fmtNum(hit.data.total_returned)} 条 · 0ms 缓存`;
    if (!hit.stale) return;
  } else {
    $("#studio-meta").textContent = "加载中…";
    renderTableSkeleton();
  }

  const signal = nextQueryAbortSignal();
  try {
    const res = await api(`/api/projects/${encodeURIComponent(projId)}/studio/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        source_id: sourceId || undefined,
        view_id: viewId,
        search: searchVal,
      }),
    });
    lruSet(cacheKey, res);
    if (rev !== studioState.revision) return;
    studioState.lastResult = res;
    renderDataResult(res);
    $("#studio-meta").textContent = `${fmtNum(res.total_returned)} 条 · ${res.duration_ms} ms`;
  } catch (err) {
    if (isAbortErr(err) || rev !== studioState.revision) return;
    if (hit) return;
    studioState.lastResult = null;
    $("#studio-meta").textContent = "加载失败";
    renderQueryErrorCard(`视图加载失败`, err.message, () => runStudioView(viewId, { forceRefresh: true }));
  }
}

async function runStudioSql() {
  if (!state.activeProject || !studioState.activeSourceId) return;
  const sql = $("#studio-sql-input").value.trim();
  const errBox = $("#studio-sql-error");
  if (!sql) return toast("请输入只读 SELECT / WITH 语句");
  const rev = ++studioState.revision;
  studioState.workMode = "sql";
  studioState.activeItemType = "sql";
  studioState.total = 0;
  studioState.inspectedRowIndex = -1;
  if (errBox) errBox.hidden = true;
  updatePager();
  syncToolbarControls();
  $("#studio-active-name").textContent = "只读 SQL 查询";
  $("#studio-meta").textContent = "执行中…";
  const signal = nextQueryAbortSignal();
  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal,
      body: JSON.stringify({
        source_id: studioState.activeSourceId,
        sql,
        search: $("#studio-search").value.trim(),
      }),
    });
    if (rev !== studioState.revision) return;
    recordLocalSqlHistory(sql);
    studioState.lastResult = res;
    renderDataResult(res);
    $("#studio-meta").textContent = `返回 ${fmtNum(res.total_returned)} 行 · ${res.duration_ms} ms`;
  } catch (err) {
    if (isAbortErr(err) || rev !== studioState.revision) return;
    $("#studio-meta").textContent = "执行失败";
    if (errBox) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    }
  }
}

async function inspectCurrentSource(notify = false, forceRefresh = false) {
  const src = getActiveSource();
  const projId = state.activeProject?.id;
  if (!projId || !src) return null;
  const targetSourceId = src.id;
  const btn = $("#btn-studio-inspect-source");
  if (btn) btn.disabled = true;
  try {
    const qs = forceRefresh ? "?refresh=1" : "";
    const res = await api(
      `/api/projects/${encodeURIComponent(projId)}/studio/source/${encodeURIComponent(targetSourceId)}/inspect${qs}`
    );
    if (state.activeProject?.id !== projId) return null;
    const idx = studioState.sources.findIndex((s) => s.id === targetSourceId);
    if (idx >= 0 && res.source) {
      studioState.sources[idx] = { ...studioState.sources[idx], ...res.source, _inspectedAt: Date.now() };
    }
    if (studioState.activeSourceId === targetSourceId) {
      renderSourceList();
      renderTableAndViewTree();
      syncToolbarControls();
    }
    if (notify) toast(`${src.engine_label} 探查完成${res.cached ? "（缓存）" : ""}`);
    return studioState.sources[idx] || res.source;
  } catch (err) {
    if (notify) toast(`探查失败：${err.message}`);
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function selectSource(sourceId, opts = {}) {
  const src = studioState.sources.find((s) => s.id === sourceId);
  if (!src) return;
  studioState.activeSourceId = sourceId;
  studioState.workMode = "data";
  studioState.activeViewId = "";
  studioState.activeTable = "";
  studioState.sortCol = "";
  studioState.sortDir = "DESC";
  studioState.lastResult = null;
  studioState.inspectedRowIndex = -1;
  studioState.userLockedLayout = false;
  studioState.layout = "table";
  $("#studio-inspector").hidden = true;
  $("#studio-search").value = "";

  renderSourceList();
  renderTableAndViewTree();
  syncToolbarControls();

  // 若该数据源 30 秒内已探查在线且未强制刷新，跳过阻塞探查实现 0ms 跨库切页
  const isRecentlyOnline =
    !opts.forceInspect &&
    src.status === "online" &&
    src._inspectedAt &&
    Date.now() - src._inspectedAt < SOURCE_INSPECT_FRESH_MS;
  const live = isRecentlyOnline ? src : (await inspectCurrentSource(false, Boolean(opts.forceInspect))) || src;
  if (studioState.activeSourceId !== sourceId) return;

  if (opts.table && live.category === "sql") {
    await runTableBrowse(opts.table, 1);
    return;
  }
  if (opts.viewId) {
    await runStudioView(opts.viewId);
    return;
  }

  if (["needs_env", "uninitialized", "binding_only", "offline"].includes(live.status)) {
    $("#studio-active-name").textContent = live.label;
    $("#studio-meta").textContent = live.status_text;
    updatePager();
    renderUnavailableState(live);
    return;
  }

  if (live.category === "sql" && live.tables?.length) {
    const preferred = [...live.tables].sort((a, b) => (b.row_count || 0) - (a.row_count || 0))[0] || live.tables[0];
    await runTableBrowse(preferred.name, 1);
  } else if (live.views?.length) {
    await runStudioView(live.views[0].id);
  } else {
    $("#studio-active-name").textContent = live.label;
    $("#studio-meta").textContent = "暂无可浏览的数据表或视图";
    renderSchemaView();
  }
}

/* ==================== OVERVIEW BOOTSTRAP ==================== */

async function refreshNiceProStatus(projectId) {
  const badge = $("#studio-np-status");
  if (!badge) return;
  try {
    const st = await api(`/api/projects/${encodeURIComponent(projectId)}/nicepro/status`);
    if (!st.bound || !st.base_url) {
      badge.hidden = true;
      return;
    }
    badge.hidden = false;
    const eng = (st.active_engine || "sqlite").toUpperCase();
    if (st.online && st.ready) {
      badge.className = "badge ok";
      badge.textContent = `服务在线 · ${eng}`;
    } else if (st.online) {
      badge.className = "badge warn";
      badge.textContent = `未就绪 · ${eng}`;
    } else {
      badge.hidden = true;
    }
  } catch {
    badge.hidden = true;
  }
}

export async function loadStudioOverview(opts = {}) {
  const p = state.activeProject;
  $("#studio-patrol-banner").hidden = true;
  $("#studio-inspector").hidden = true;
  const npLink = $("#studio-nicepro-link");
  const npBadge = $("#studio-np-status");

  if (!p) {
    studioState.sources = [];
    studioState.activeSourceId = "";
    studioState.tabs = [];
    renderTabsBar();
    renderSourceList();
    renderTableAndViewTree();
    syncToolbarControls();
    if (npLink) npLink.hidden = true;
    if (npBadge) npBadge.hidden = true;
    $("#studio-active-name").textContent = "欢迎使用 nicePro Studio";
    $("#studio-meta").textContent = "";
    $("#studio-canvas").innerHTML = `
      <div class="db-state-center">
        <div class="db-state-card" data-engine="sqlite">
          <h2>统一管理你的多引擎数据库</h2>
          <p class="muted">支持本机 SQLite、PostgreSQL、远程 libSQL (sqld/Turso)、Cloudflare D1 与 nicePro 实时 API，在同一工作台浏览数据、表结构与跨库行数对比。</p>
          <div class="row-gap">
            <button type="button" class="btn primary" id="btn-empty-new-proj">+ 新建项目</button>
            <button type="button" class="btn" id="btn-empty-scan-np" title="扫描本地 nicePro 仓库的 applications/*/src/ 与 deploy/*/nicepro.deploy.json，自动识别按 nicePro 框架编写的业务应用">扫描本地 nicePro 目录</button>
            <button type="button" class="btn" id="btn-empty-start-tour">查看 6 步使用向导</button>
          </div>
        </div>
      </div>`;
    $("#studio-canvas").querySelector("#btn-empty-new-proj")?.addEventListener("click", () => openNewProjectModal("create"));
    $("#studio-canvas").querySelector("#btn-empty-scan-np")?.addEventListener("click", () => openNewProjectModal("scan"));
    $("#studio-canvas").querySelector("#btn-empty-start-tour")?.addEventListener("click", () => startTour(0));
    return;
  }

  // 切换项目时重置标签页、当前源与客户端查询缓存
  const projId = p.id;
  if (studioState.projectId && studioState.projectId !== projId) {
    clearClientQueryCache();
    studioState.tabs = [];
    studioState.activeTabKey = "";
    studioState.activeSourceId = "";
    studioState.lastResult = null;
    renderTabsBar();
  }

  try {
    const ov = await api(`/api/projects/${encodeURIComponent(projId)}/studio/overview`);
    if (state.activeProject?.id !== projId) return;
    studioState.projectId = projId;
    studioState.overview = ov;
    studioState.sources = ov.data_sources || [];

    if (ov.nicepro?.console_url) {
      npLink.href = ov.nicepro.console_url;
      npLink.hidden = false;
    } else {
      npLink.hidden = true;
    }
    refreshNiceProStatus(p.id);
    renderSourceList();

    const targetSourceId =
      (opts.sourceId && studioState.sources.some((s) => s.id === opts.sourceId) && opts.sourceId) ||
      (studioState.activeSourceId && studioState.sources.some((s) => s.id === studioState.activeSourceId) && studioState.activeSourceId) ||
      ov.active_source_id ||
      studioState.sources[0]?.id ||
      "";

    if (targetSourceId) {
      await selectSource(targetSourceId, opts);
    } else {
      studioState.activeSourceId = "";
      renderTableAndViewTree();
      syncToolbarControls();
      $("#studio-active-name").textContent = p.name;
      $("#studio-meta").textContent = "尚未绑定数据源";
      $("#studio-canvas").innerHTML = `
        <div class="db-state-center">
          <div class="db-state-card" data-engine="sqlite">
            <h2>当前项目尚未挂载数据库</h2>
            <p class="muted">点击下方按钮立即挂载本地 SQLite、PostgreSQL（env: 引用）、远程 libSQL 或 Cloudflare D1 REST 数据库。</p>
            <div class="row-gap"><button type="button" class="btn primary" id="btn-empty-add-db">+ 挂载数据库</button></div>
          </div>
        </div>`;
      $("#studio-canvas").querySelector("#btn-empty-add-db")?.addEventListener("click", () => $("#btn-studio-add-source")?.click());
    }
  } catch (err) {
    $("#studio-meta").textContent = `初始化失败：${err.message}`;
  }
}

/* ==================== CTRL+K COMMAND PALETTE ==================== */

const cmdkState = { items: [], activeIndex: 0 };

function buildCmdKItems(query) {
  const q = query.trim().toLowerCase();
  const items = [];
  const src = getActiveSource();

  // 1. 当前库数据表（仅 SQL 源支持按表浏览）与快捷视图
  if (src?.category === "sql" && src?.tables?.length) {
    for (const t of src.tables) {
      items.push({
        group: `当前库数据表 (${shortSourceName(src)})`,
        title: t.name,
        sub: t.label && t.label !== t.name ? t.label : `${t.row_count ?? "—"} 行`,
        badge: shortEngineTag(src.kind),
        engine: src.kind,
        run: () => {
          studioState.sortCol = "";
          runTableBrowse(t.name, 1);
        },
      });
    }
  }
  if (src?.views?.length) {
    for (const v of src.views) {
      items.push({
        group: `快捷视图 (${shortSourceName(src)})`,
        title: v.title,
        sub: v.description || v.endpoint || v.id,
        badge: shortEngineTag(src.kind),
        engine: src.kind,
        run: () => runStudioView(v.id),
      });
    }
  }

  // 2. 当前项目数据库引擎
  for (const s of studioState.sources) {
    items.push({
      group: "切换数据库引擎",
      title: shortSourceName(s),
      sub: `${s.engine_label} · ${s.target_summary}`,
      badge: shortSourceStatus(s).text,
      engine: s.kind,
      run: () => selectSource(s.id),
    });
  }

  // 3. 切换项目
  for (const p of state.projects) {
    items.push({
      group: "切换项目",
      title: p.name,
      sub: p.description || p.id,
      badge: state.activeProject?.id === p.id ? "当前" : "项目",
      run: () => activateProject(p, true),
    });
  }

  // 4. 快捷操作
  const sqlCount = studioState.sources.filter((s) => s.category === "sql").length;
  if (sqlCount >= 2) {
    items.push({
      group: "快捷操作",
      title: "对比多库表行数",
      sub: `横向核对 ${sqlCount} 个 SQL 引擎一致性`,
      badge: "Compare",
      run: () => openComparisonView(),
    });
    items.push({
      group: "快捷操作",
      title: "跨数据库迁移向导（Dry-Run + 自动核验）",
      sub: `在 ${sqlCount} 个 SQL 引擎间安全合并或覆盖同步数据`,
      badge: "Migrate",
      run: () => openMigrateWizard(),
    });
  }
  if (src?.category === "sql") {
    items.push({
      group: "快捷操作",
      title: "打开只读 SQL 查询",
      sub: `在 ${src.label} 中执行 SELECT / WITH`,
      badge: "SQL",
      run: () => {
        studioState.workMode = "sql";
        syncToolbarControls();
        $("#studio-sql-input")?.focus();
      },
    });
    items.push({
      group: "快捷操作",
      title: "查看表分布与列结构",
      sub: `检视 ${src.label} 的表占比、列定义与中文说明`,
      badge: "Schema",
      run: () => {
        studioState.workMode = "schema";
        studioState.schemaSubView = "columns";
        syncToolbarControls();
        renderSchemaView();
      },
    });
    items.push({
      group: "快捷操作",
      title: "打开 ER 表关系图",
      sub: `可视化查看 ${src.label} 的外键与 *_id 表关联`,
      badge: "ER",
      run: () => {
        studioState.workMode = "schema";
        studioState.schemaSubView = "er";
        syncToolbarControls();
        renderSchemaView();
      },
    });
  }
  items.push(
    { group: "快捷操作", title: "新建项目（可同时挂载首个数据库）", sub: "创建项目并配置 SQLite / PG / libSQL / D1", badge: "New", run: () => openNewProjectModal("create") },
    { group: "快捷操作", title: "打开分步使用向导（6 步）", sub: "手把手演示选项目、切库、看表、SQL 与对比", badge: "Guide", run: () => startTour(0) },
    { group: "快捷操作", title: "挂载新数据库 (SQLite / PG / libSQL / D1)", sub: "通过 SecretRef 安全挂载", badge: "+", run: () => $("#btn-studio-add-source")?.click() },
    { group: "快捷操作", title: "导出当前结果为 CSV", sub: "UTF-8 带 BOM，Excel 直接打开", badge: "CSV", run: () => exportCurrentRows("csv") },
    { group: "快捷操作", title: "扫描本地 nicePro 目录（查看识别规则）", sub: "扫描仓库 applications/*/src/ 与 deploy/*/nicepro.deploy.json", badge: "Scan", run: () => openNewProjectModal("scan") },
    { group: "主题切换", title: "切换至「暗夜」主题", sub: "Obsidian Dark (Alt+1)", badge: "V1", run: () => document.querySelector('[data-theme-set="v1"]')?.click() },
    { group: "主题切换", title: "切换至「明快」主题", sub: "Daylight Studio (Alt+2)", badge: "V2", run: () => document.querySelector('[data-theme-set="v2"]')?.click() },
    { group: "主题切换", title: "切换至「遥测」主题", sub: "Tactical HUD (Alt+3)", badge: "V3", run: () => document.querySelector('[data-theme-set="v3"]')?.click() }
  );

  if (!q) return items.slice(0, 14);
  return items.filter(
    (it) =>
      it.title.toLowerCase().includes(q) ||
      it.sub.toLowerCase().includes(q) ||
      it.group.toLowerCase().includes(q) ||
      it.badge.toLowerCase().includes(q)
  );
}

function renderCmdK() {
  const listEl = $("#cmdk-list");
  if (!listEl) return;
  const items = cmdkState.items;
  if (!items.length) {
    listEl.innerHTML = `<div class="cmdk-empty">无匹配结果</div>`;
    return;
  }
  if (cmdkState.activeIndex >= items.length) cmdkState.activeIndex = 0;
  listEl.textContent = "";
  let lastGroup = "";
  items.forEach((it, idx) => {
    if (it.group !== lastGroup) {
      lastGroup = it.group;
      const g = document.createElement("div");
      g.className = "cmdk-group";
      g.textContent = it.group;
      listEl.append(g);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `cmdk-item${idx === cmdkState.activeIndex ? " active" : ""}`;
    btn.innerHTML = `
      <span class="cmdk-item-left">
        ${it.engine ? `<span class="db-eng-dot" data-engine="${esc(it.engine)}"></span>` : ""}
        <strong>${esc(it.title)}</strong>
        <span class="muted">${esc(it.sub)}</span>
      </span>
      <span class="cmdk-badge">${esc(it.badge)}</span>`;
    btn.onmouseenter = () => {
      cmdkState.activeIndex = idx;
      listEl.querySelectorAll(".cmdk-item").forEach((el, i) => el.classList.toggle("active", i === idx));
    };
    btn.onclick = () => {
      closeCmdK();
      it.run();
    };
    listEl.append(btn);
  });
}

function openCmdK() {
  const overlay = $("#cmdk-overlay");
  const input = $("#cmdk-input");
  if (!overlay || !input) return;
  overlay.hidden = false;
  input.value = "";
  cmdkState.activeIndex = 0;
  cmdkState.items = buildCmdKItems("");
  renderCmdK();
  requestAnimationFrame(() => input.focus());
}

function closeCmdK() {
  const overlay = $("#cmdk-overlay");
  if (overlay) overlay.hidden = true;
}

/* ==================== SIDEBAR RESIZE HANDLE ==================== */

function initSidebarResize() {
  const handle = $("#db-resize-handle");
  const workbench = document.querySelector(".db-workbench");
  if (!handle || !workbench) return;

  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (saved >= 200 && saved <= 420) {
      workbench.style.setProperty("--db-sidebar-w", `${saved}px`);
    }
  } catch {}

  let dragging = false;
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    dragging = true;
    handle.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const w = Math.max(200, Math.min(420, Math.round(e.clientX)));
    workbench.style.setProperty("--db-sidebar-w", `${w}px`);
  });
  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    const val = parseInt(getComputedStyle(workbench).getPropertyValue("--db-sidebar-w"), 10);
    if (val) {
      try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(val)); } catch {}
    }
  });
  handle.addEventListener("dblclick", () => {
    workbench.style.setProperty("--db-sidebar-w", "260px");
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, "260"); } catch {}
  });
}

/* ==================== EXPORT & MANUAL SOURCE ==================== */

function downloadBlob(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCurrentRows(format) {
  const rows = studioState.lastResult?.rows || [];
  if (!rows.length) return toast("当前没有可导出的记录");
  const baseName = (studioState.activeTable || studioState.activeViewId || "export").replace(/[^a-zA-Z0-9_-]/g, "_");
  if (format === "json") {
    downloadBlob(`${baseName}.json`, JSON.stringify(rows, null, 2), "application/json;charset=utf-8");
    return;
  }
  const cols = Object.keys(rows[0]);
  const escCsv = (v) => {
    const s = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.map(escCsv).join(","), ...rows.map((r) => cols.map((c) => escCsv(r[c])).join(","))].join("\r\n");
  downloadBlob(`${baseName}.csv`, `\uFEFF${csv}`, "text/csv;charset=utf-8");
}

function applyAddSourcePreset(preset) {
  studioState.addPreset = preset;
  document.querySelectorAll("[data-src-preset]").forEach((btn) => {
    btn.classList.toggle("primary", btn.dataset.srcPreset === preset);
  });
  document.querySelectorAll("[data-src-field]").forEach((el) => {
    el.hidden = el.dataset.srcField !== preset;
  });
}

async function saveManualSource() {
  if (!state.activeProject) return toast("请先选择一个项目");
  const provider = studioState.addPreset;
  const label = $("#src-label").value.trim();
  const payload = { provider, label, connection: {}, secret_refs: {} };

  if (provider === "sqlite") {
    payload.connection.filePath = $("#src-sqlite-path").value.trim();
  } else if (provider === "postgres") {
    payload.connection.sslMode = $("#src-pg-ssl").value;
    payload.secret_refs.connectionString = $("#src-pg-dsn-ref").value.trim();
  } else if (provider === "libsql") {
    payload.connection.url = $("#src-libsql-url").value.trim();
    const tokRef = $("#src-libsql-token-ref").value.trim();
    if (tokRef) payload.secret_refs.authToken = tokRef;
  } else if (provider === "d1") {
    payload.transport = "d1-rest";
    payload.connection.accountId = $("#src-d1-account").value.trim();
    payload.connection.databaseId = $("#src-d1-dbid").value.trim();
    payload.secret_refs.apiToken = $("#src-d1-token-ref").value.trim();
  }

  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    $("#studio-add-source-card").hidden = true;
    $("#src-label").value = "";
    clearClientQueryCache();
    toast(`已挂载「${res.source.label}」`);
    await loadStudioOverview({ sourceId: `manual:${res.source.id}` });
  } catch (err) {
    toast(`挂载失败：${err.message}`);
  }
}

function closeTopMenus() {
  document.querySelectorAll("details.more-menu[open]").forEach((d) => { d.open = false; });
}

/* ==================== QUICK NEW PROJECT & WORKSPACE SCAN MODAL ==================== */

let npModalDbPreset = "none";

function switchNewProjectModalTab(tab) {
  document.querySelectorAll("[data-np-modal-tab]").forEach((btn) => {
    const active = btn.dataset.npModalTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  const createPane = $("#np-modal-pane-create");
  const scanPane = $("#np-modal-pane-scan");
  const createFoot = $("#np-modal-foot-create");
  const scanFoot = $("#np-modal-foot-scan");
  if (createPane) createPane.hidden = tab !== "create";
  if (scanPane) scanPane.hidden = tab !== "scan";
  if (createFoot) createFoot.hidden = tab !== "create";
  if (scanFoot) scanFoot.hidden = tab !== "scan";
  if (tab === "scan") {
    previewNiceProWorkspaceDir($("#np-scan-dir")?.value?.trim() || "");
  } else {
    requestAnimationFrame(() => $("#np-proj-name")?.focus());
  }
}

function applyNpModalDbPreset(preset) {
  npModalDbPreset = preset;
  document.querySelectorAll("[data-np-db-preset]").forEach((btn) => {
    const active = btn.dataset.npDbPreset === preset;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  const wrap = $("#np-db-fields-wrap");
  if (wrap) wrap.hidden = preset === "none";
  document.querySelectorAll("[data-np-db-field]").forEach((el) => {
    el.hidden = el.dataset.npDbField !== preset;
  });
}

async function previewNiceProWorkspaceDir(repoDir = "") {
  const box = $("#np-scan-preview-box");
  const input = $("#np-scan-dir");
  if (!box) return;
  box.innerHTML = `<span class="muted">正在检测目录结构…</span>`;
  try {
    const qs = repoDir ? `?repo_dir=${encodeURIComponent(repoDir)}` : "";
    const info = await api(`/api/projects/nicepro-workspace-info${qs}`);
    if (input && !input.value.trim()) input.value = info.default_repo_dir || "";
    if (!info.exists) {
      box.innerHTML = `<span style="color:var(--warn)">未在该目录下找到 <code>applications/</code> 文件夹</span><div class="muted" style="margin-top:4px">请确认填写的是 nicePro 仓库根目录（包含 <code>applications/</code> 和 <code>deploy/</code>），或改用「手动新建项目」。</div>`;
      return;
    }
    const apps = info.detected_apps || [];
    if (!apps.length) {
      box.innerHTML = `<span style="color:var(--warn)">已找到 <code>applications/</code>，但其中没有包含 <code>src/index.ts</code> 或 <code>src/schema.ts</code> 的 nicePro 应用包。</span>`;
      return;
    }
    const chips = apps
      .map(
        (a) =>
          `<span class="np-scan-chip"><strong class="mono">${esc(a.app_id)}</strong><span class="muted">${a.tables} 张表${a.active_engine ? ` · ${esc(a.active_engine.toUpperCase())}` : ""}</span></span>`
      )
      .join("");
    box.innerHTML = `<div>已检测到 <strong>${apps.length} 个 nicePro 应用包</strong>（目录：<code>${esc(info.apps_dir)}</code>）：</div><div class="np-scan-chips">${chips}</div>`;
  } catch (err) {
    box.innerHTML = `<span style="color:var(--err)">检测失败：${esc(err.message)}</span>`;
  }
}

function openNewProjectModal(initialTab = "create") {
  closeTopMenus();
  const overlay = $("#new-project-modal");
  if (!overlay) return;
  overlay.hidden = false;
  const errEl = $("#np-proj-error");
  if (errEl) errEl.hidden = true;
  applyNpModalDbPreset("none");
  switchNewProjectModalTab(initialTab);
}

function closeNewProjectModal() {
  const overlay = $("#new-project-modal");
  if (overlay) overlay.hidden = true;
}

async function submitQuickNewProject() {
  const name = ($("#np-proj-name")?.value || "").trim();
  const description = ($("#np-proj-desc")?.value || "").trim();
  const errEl = $("#np-proj-error");
  if (errEl) errEl.hidden = true;

  if (!name) {
    if (errEl) {
      errEl.textContent = "请先填写项目名称";
      errEl.hidden = false;
    }
    $("#np-proj-name")?.focus();
    return;
  }

  let dbPayload = null;
  if (npModalDbPreset !== "none") {
    const label = ($("#np-db-label")?.value || "").trim();
    dbPayload = { provider: npModalDbPreset, label, connection: {}, secret_refs: {} };
    if (npModalDbPreset === "sqlite") {
      dbPayload.connection.filePath = ($("#np-db-sqlite-path")?.value || "").trim();
    } else if (npModalDbPreset === "postgres") {
      dbPayload.connection.sslMode = $("#np-db-pg-ssl")?.value || "disable";
      dbPayload.secret_refs.connectionString = ($("#np-db-pg-dsn-ref")?.value || "").trim();
    } else if (npModalDbPreset === "libsql") {
      dbPayload.connection.url = ($("#np-db-libsql-url")?.value || "").trim();
      const tok = ($("#np-db-libsql-token-ref")?.value || "").trim();
      if (tok) dbPayload.secret_refs.authToken = tok;
    } else if (npModalDbPreset === "d1") {
      dbPayload.transport = "d1-rest";
      dbPayload.connection.accountId = ($("#np-db-d1-account")?.value || "").trim();
      dbPayload.connection.databaseId = ($("#np-db-d1-dbid")?.value || "").trim();
      dbPayload.secret_refs.apiToken = ($("#np-db-d1-token-ref")?.value || "").trim();
    }
  }

  const btn = $("#btn-np-create-submit");
  if (btn) btn.disabled = true;
  try {
    const created = await api("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description }),
    });
    const proj = created.project;

    if (dbPayload && proj?.id) {
      try {
        await api(`/api/projects/${encodeURIComponent(proj.id)}/sources`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(dbPayload),
        });
      } catch (dbErr) {
        // 项目已建，但首个数据库参数校验未通过：回滚删除空项目，保留弹窗让用户改参数
        await api(`/api/projects/${encodeURIComponent(proj.id)}`, { method: "DELETE" }).catch(() => {});
        throw dbErr;
      }
    }

    $("#np-proj-name").value = "";
    $("#np-proj-desc").value = "";
    $("#np-db-label").value = "";
    closeNewProjectModal();
    clearClientQueryCache();
    await loadProjects();
    const fresh = state.projects.find((x) => x.id === proj.id) || proj;
    if (fresh) activateProject(fresh, false);
    switchTab("studio");
    await loadStudioOverview();
    toast(`已创建项目「${fresh.name}」`);
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } else {
      toast(`创建失败：${err.message}`);
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ==================== 3-STEP VISUAL CROSS-DB MIGRATION WIZARD ==================== */

const migState = {
  step: 1,
  mode: "upsert",
  plan: null,
  selectedTables: new Set(),
};

function setMigStep(step) {
  migState.step = step;
  for (const s of [1, 2, 3]) {
    const pane = $(`#mig-pane-${s}`);
    const foot = $(`#mig-foot-${s}`);
    if (pane) pane.hidden = s !== step;
    if (foot) foot.hidden = s !== step;
  }
  document.querySelectorAll("[data-mig-step]").forEach((el) => {
    const n = Number(el.dataset.migStep);
    el.classList.toggle("active", n === step);
    el.classList.toggle("done", n < step);
  });
}

function setMigMode(mode) {
  migState.mode = mode === "replace" ? "replace" : "upsert";
  document.querySelectorAll("[data-mig-mode]").forEach((btn) => {
    const active = btn.dataset.migMode === migState.mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", String(active));
  });
}

function updateMigExecuteBtn() {
  const execBtn = $("#btn-mig-execute");
  const hint = $("#mig-selected-hint");
  const count = migState.selectedTables.size;
  const rowsEst = (migState.plan?.tables || [])
    .filter((t) => migState.selectedTables.has(t.table))
    .reduce((acc, t) => acc + (t.source_rows || 0), 0);
  if (hint) hint.textContent = `已选 ${count} 张表 · 预计写入 ${fmtNum(rowsEst)} 行`;
  const needConfirm = migState.mode === "replace";
  const confirmed = !needConfirm || Boolean($("#mig-confirm-replace")?.checked);
  if (execBtn) execBtn.disabled = count === 0 || !confirmed;
}

function openMigrateWizard() {
  if (!state.activeProject) return toast("请先选择一个项目");
  const sqlSources = studioState.sources.filter((s) => s.category === "sql");
  if (sqlSources.length < 2) {
    return toast("当前项目至少需要 2 个 SQL 数据库源才能进行跨库迁移");
  }
  const srcSel = $("#mig-source-select");
  const tgtSel = $("#mig-target-select");
  const buildOpts = (sel) => {
    sel.textContent = "";
    for (const s of sqlSources) {
      const opt = document.createElement("option");
      opt.value = s.id;
      const st = shortSourceStatus(s).text;
      opt.textContent = `${s.label} (${st})`;
      sel.append(opt);
    }
  };
  buildOpts(srcSel);
  buildOpts(tgtSel);

  const defaultSrc =
    sqlSources.find((s) => s.id === studioState.activeSourceId && (s.status === "online" || s.status === "ready")) ||
    sqlSources.find((s) => s.status === "online" || s.status === "ready") ||
    sqlSources[0];
  const defaultTgt =
    sqlSources.find((s) => s.id !== defaultSrc.id && (s.status === "online" || s.status === "ready" || s.status === "uninitialized")) ||
    sqlSources.find((s) => s.id !== defaultSrc.id) ||
    sqlSources[0];
  srcSel.value = defaultSrc.id;
  tgtSel.value = defaultTgt.id;

  setMigMode("upsert");
  $("#mig-create-missing").checked = true;
  $("#mig-err-1").hidden = true;
  $("#mig-err-2").hidden = true;
  migState.plan = null;
  migState.selectedTables = new Set();
  setMigStep(1);
  $("#migrate-modal").hidden = false;
}

function closeMigrateWizard() {
  const modal = $("#migrate-modal");
  if (modal) modal.hidden = true;
}

function renderMigrationPlan(plan) {
  migState.plan = plan;
  migState.selectedTables = new Set(plan.tables.filter((t) => t.default_selected).map((t) => t.table));

  const modeBadge =
    plan.mode === "replace"
      ? `<span class="badge warn">清空覆盖 (Replace)</span>`
      : `<span class="badge ok">安全合并 (Upsert)</span>`;
  $("#mig-plan-summary").innerHTML = `
    <div class="row-gap">
      <span class="engine-chip" data-engine="${esc(plan.source.kind)}">${esc(plan.source.engine_label)}</span>
      <strong>${esc(shortSourceName(plan.source))}</strong>
      <span class="muted">→</span>
      <span class="engine-chip" data-engine="${esc(plan.target.kind)}">${esc(plan.target.engine_label)}</span>
      <strong>${esc(shortSourceName(plan.target))}</strong>
    </div>
    <div class="row-gap">${modeBadge}<span class="muted mono">可迁 ${plan.migratable_tables} / ${plan.tables.length} 表</span></div>`;

  const warnBox = $("#mig-plan-warnings");
  if (plan.warnings?.length) {
    warnBox.hidden = false;
    warnBox.innerHTML = `<ul>${plan.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`;
  } else {
    warnBox.hidden = true;
  }

  const tbody = $("#mig-plan-tbody");
  tbody.innerHTML = plan.tables
    .map((t) => {
      const checked = migState.selectedTables.has(t.table) ? "checked" : "";
      const disabled = t.can_migrate ? "" : "disabled";
      const deltaHtml =
        t.delta === null
          ? `<span class="muted">—</span>`
          : t.delta > 0
          ? `<span class="cmp-delta pos">+${fmtNum(t.delta)}</span>`
          : t.delta < 0
          ? `<span class="cmp-delta neg">${fmtNum(t.delta)}</span>`
          : `<span class="muted">0</span>`;
      const tone =
        t.status === "ready"
          ? "ok"
          : t.status === "will_create"
          ? "blue"
          : t.status === "no_pk_for_upsert"
          ? "warn"
          : "err";
      return `<tr>
        <td><input type="checkbox" class="mig-tbl-chk" data-mig-tbl="${esc(t.table)}" ${checked} ${disabled} /></td>
        <td><strong class="mono">${esc(t.table)}</strong>${t.label && t.label !== t.table ? ` <span class="muted" style="font-size:11px">${esc(t.label)}</span>` : ""}</td>
        <td class="mono">${fmtNum(t.source_rows)}</td>
        <td class="mono">${t.target_rows === null ? "无此表" : fmtNum(t.target_rows)}</td>
        <td>${deltaHtml}</td>
        <td class="mono">${t.common_columns.length} 列</td>
        <td><span class="badge ${tone}">${esc(t.status_text)}</span></td>
      </tr>`;
    })
    .join("");

  const migratableNames = plan.tables.filter((t) => t.can_migrate).map((t) => t.table);
  const selAll = $("#mig-select-all");
  selAll.checked = migratableNames.length > 0 && migratableNames.every((n) => migState.selectedTables.has(n));
  selAll.onchange = () => {
    migState.selectedTables.clear();
    if (selAll.checked) migratableNames.forEach((n) => migState.selectedTables.add(n));
    tbody.querySelectorAll(".mig-tbl-chk:not(:disabled)").forEach((cb) => { cb.checked = selAll.checked; });
    updateMigExecuteBtn();
  };
  tbody.onchange = (e) => {
    const cb = e.target.closest(".mig-tbl-chk");
    if (!cb) return;
    if (cb.checked) migState.selectedTables.add(cb.dataset.migTbl);
    else migState.selectedTables.delete(cb.dataset.migTbl);
    selAll.checked = migratableNames.length > 0 && migratableNames.every((n) => migState.selectedTables.has(n));
    updateMigExecuteBtn();
  };

  const confirmWrap = $("#mig-replace-confirm-wrap");
  const confirmCb = $("#mig-confirm-replace");
  confirmCb.checked = false;
  confirmWrap.hidden = plan.mode !== "replace";
  $("#mig-confirm-replace-text").textContent = `我已确认清空目标库「${plan.target.label}」所选表并用源库数据覆盖`;
  confirmCb.onchange = updateMigExecuteBtn;
  $("#mig-err-2").hidden = true;
  updateMigExecuteBtn();
}

async function runMigrationPlanStep() {
  if (!state.activeProject) return;
  const sourceId = $("#mig-source-select").value;
  const targetId = $("#mig-target-select").value;
  const errEl = $("#mig-err-1");
  errEl.hidden = true;

  if (!sourceId || !targetId || sourceId === targetId) {
    errEl.textContent = "源数据库和目标数据库不能相同";
    errEl.hidden = false;
    return;
  }

  const btn = $("#btn-mig-run-plan");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "正在只读预演…";
  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/migrate/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: sourceId,
        target_id: targetId,
        mode: migState.mode,
        create_missing_tables: Boolean($("#mig-create-missing").checked),
      }),
    });
    renderMigrationPlan(res.plan);
    setMigStep(2);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function runMigrationExecuteStep() {
  if (!state.activeProject || !migState.plan) return;
  const tables = [...migState.selectedTables];
  if (!tables.length) return;
  const errEl = $("#mig-err-2");
  errEl.hidden = true;

  const btn = $("#btn-mig-execute");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "正在迁移并核验…";

  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/studio/migrate/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: migState.plan.source.id,
        target_id: migState.plan.target.id,
        tables,
        mode: migState.mode,
        create_missing_tables: Boolean($("#mig-create-missing").checked),
        confirm_replace: migState.mode === "replace" ? Boolean($("#mig-confirm-replace").checked) : false,
      }),
    });
    const report = res.report;
    clearClientQueryCache();
    const banner = $("#mig-result-banner");
    banner.className = `mig-result-banner ${report.ok && report.overall_parity_ok ? "ok" : "err"}`;
    banner.innerHTML = report.ok && report.overall_parity_ok
      ? `<strong>迁移完成且核验通过 ✓</strong> 共迁移 <strong>${report.total_tables_migrated}</strong> 张表、写入 <strong>${fmtNum(report.total_rows_written)}</strong> 行（耗时 ${report.duration_ms} ms）。`
      : `<strong>迁移已结束（部分表存在告警或失败）</strong> 已成功 ${report.total_tables_migrated} 张表，写入 ${fmtNum(report.total_rows_written)} 行（耗时 ${report.duration_ms} ms），请查看下方逐表详情。`;

    $("#mig-result-tbody").innerHTML = (report.tables || [])
      .map((t) => {
        const badge =
          t.status === "ok" && t.parity_ok
            ? `<span class="badge ok">已一致 ✓</span>`
            : t.status === "ok"
            ? `<span class="badge warn">已写入</span>`
            : t.status === "skipped"
            ? `<span class="badge gray">跳过</span>`
            : `<span class="badge err" title="${esc(t.error || "")}">失败</span>`;
        return `<tr>
          <td><strong class="mono">${esc(t.table)}</strong>${t.created_table ? ` <span class="badge blue">新建表</span>` : ""}${t.error ? `<div class="muted" style="font-size:11px;color:var(--danger)">${esc(t.error)}</div>` : ""}</td>
          <td class="mono">${fmtNum(t.source_before)} / ${t.target_before === null ? "无" : fmtNum(t.target_before)}</td>
          <td class="mono">${fmtNum(t.rows_written)}</td>
          <td class="mono">${fmtNum(t.source_after)} / ${t.target_after === null ? "无" : fmtNum(t.target_after)}</td>
          <td class="mono">${t.duration_ms} ms</td>
          <td>${badge}</td>
        </tr>`;
      })
      .join("");
    setMigStep(3);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

$("#btn-close-migrate")?.addEventListener("click", closeMigrateWizard);
$("#btn-mig-cancel-1")?.addEventListener("click", closeMigrateWizard);
$("#migrate-modal")?.addEventListener("click", (e) => {
  if (e.target === $("#migrate-modal")) closeMigrateWizard();
});
$("#btn-mig-swap")?.addEventListener("click", () => {
  const s = $("#mig-source-select");
  const t = $("#mig-target-select");
  const tmp = s.value;
  s.value = t.value;
  t.value = tmp;
});
document.querySelectorAll("[data-mig-mode]").forEach((btn) => {
  btn.addEventListener("click", () => setMigMode(btn.dataset.migMode));
});
$("#btn-mig-run-plan")?.addEventListener("click", runMigrationPlanStep);
$("#btn-mig-back")?.addEventListener("click", () => setMigStep(1));
$("#btn-mig-execute")?.addEventListener("click", runMigrationExecuteStep);
$("#btn-mig-again")?.addEventListener("click", () => openMigrateWizard());
$("#btn-mig-done")?.addEventListener("click", () => {
  closeMigrateWizard();
  if (studioState.workMode === "compare") openComparisonView(true);
  else loadStudioOverview();
});

/* ==================== EVENT BINDINGS ==================== */

async function connectNicePro(repoDir = "") {
  closeTopMenus();
  toast("正在扫描 nicePro 目录…");
  try {
    const res = await api("/api/projects/connect-nicepro", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(repoDir ? { repo_dir: repoDir } : {}),
    });
    closeNewProjectModal();
    clearClientQueryCache();
    await loadProjects();
    const target = res.projects?.find((x) => x.local_sqlite_path || x.d1_id) || res.projects?.[0];
    if (target) activateProject(target, false);
    switchTab("studio");
    await loadStudioOverview();
    toast(`已导入 ${res.count} 个 nicePro 应用包`);
  } catch (err) {
    toast(`扫描导入失败：${err.message}`);
  }
}

$("#btn-quick-new-project")?.addEventListener("click", () => openNewProjectModal("create"));
$("#btn-close-new-project")?.addEventListener("click", closeNewProjectModal);
$("#btn-np-create-cancel")?.addEventListener("click", closeNewProjectModal);
$("#btn-np-scan-cancel")?.addEventListener("click", closeNewProjectModal);
$("#new-project-modal")?.addEventListener("click", (e) => {
  if (e.target === $("#new-project-modal")) closeNewProjectModal();
});
document.querySelectorAll("[data-np-modal-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchNewProjectModalTab(btn.dataset.npModalTab));
});
document.querySelectorAll("[data-np-db-preset]").forEach((btn) => {
  btn.addEventListener("click", () => applyNpModalDbPreset(btn.dataset.npDbPreset));
});
$("#btn-np-create-submit")?.addEventListener("click", submitQuickNewProject);
$("#np-proj-name")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitQuickNewProject();
});
$("#btn-np-goto-full-mgr")?.addEventListener("click", () => {
  closeNewProjectModal();
  switchTab("projects");
  $("#btn-new-proj")?.click();
});
$("#btn-np-scan-preview")?.addEventListener("click", () => {
  previewNiceProWorkspaceDir($("#np-scan-dir")?.value?.trim() || "");
});
$("#np-scan-dir")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") previewNiceProWorkspaceDir($("#np-scan-dir")?.value?.trim() || "");
});
$("#btn-np-scan-import")?.addEventListener("click", () => {
  connectNicePro($("#np-scan-dir")?.value?.trim() || "");
});

$("#btn-connect-nicepro")?.addEventListener("click", () => openNewProjectModal("scan"));
$("#btn-studio-connect-np")?.addEventListener("click", () => openNewProjectModal("scan"));
$("#btn-studio-inspect-source")?.addEventListener("click", () => inspectCurrentSource(true, true));
$("#btn-studio-compare")?.addEventListener("click", () => {
  if (studioState.workMode === "compare") {
    const sid = studioState.activeSourceId || studioState.sources[0]?.id;
    if (sid) selectSource(sid);
  } else {
    openComparisonView();
  }
});

$("#studio-table-filter")?.addEventListener("input", (e) => {
  studioState.tableFilter = e.target.value;
  renderTableAndViewTree();
});

$("#btn-studio-add-source")?.addEventListener("click", () => {
  if (!state.activeProject) return toast("请先选择一个项目");
  const card = $("#studio-add-source-card");
  card.hidden = !card.hidden;
  if (!card.hidden) applyAddSourcePreset(studioState.addPreset);
});
$("#btn-studio-close-add")?.addEventListener("click", () => { $("#studio-add-source-card").hidden = true; });
$("#btn-studio-save-source")?.addEventListener("click", saveManualSource);
document.querySelectorAll("[data-src-preset]").forEach((btn) => {
  btn.addEventListener("click", () => applyAddSourcePreset(btn.dataset.srcPreset));
});

function rerunCurrent(forceRefresh = false) {
  if (studioState.workMode === "compare") {
    openComparisonView(forceRefresh);
  } else if (studioState.workMode === "schema") {
    inspectCurrentSource(false, forceRefresh).then(() => renderSchemaView());
  } else if (studioState.workMode === "sql") {
    runStudioSql();
  } else if (studioState.activeItemType === "table" && studioState.activeTable) {
    runTableBrowse(studioState.activeTable, forceRefresh ? studioState.page : 1, { forceRefresh });
  } else if (studioState.activeItemType === "view" && studioState.activeViewId) {
    runStudioView(studioState.activeViewId, { forceRefresh });
  } else {
    loadStudioOverview();
  }
}

$("#btn-studio-refresh")?.addEventListener("click", () => rerunCurrent(true));
$("#studio-search")?.addEventListener("input", () => {
  syncToolbarControls();
  clearTimeout(studioState.searchTimer);
  studioState.searchTimer = setTimeout(() => {
    if (studioState.workMode === "data") rerunCurrent();
  }, 260);
});
$("#studio-search")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    clearTimeout(studioState.searchTimer);
    rerunCurrent();
  }
});
$("#btn-studio-search-clear")?.addEventListener("click", () => {
  $("#studio-search").value = "";
  syncToolbarControls();
  rerunCurrent();
});

$("#studio-limit-select")?.addEventListener("change", (e) => {
  studioState.limit = Number(e.target.value) || 50;
  if (studioState.activeTable) runTableBrowse(studioState.activeTable, 1);
});
$("#btn-studio-prev")?.addEventListener("click", () => {
  if (studioState.page > 1 && studioState.activeTable) runTableBrowse(studioState.activeTable, studioState.page - 1);
});
$("#btn-studio-next")?.addEventListener("click", () => {
  if (studioState.activeTable) runTableBrowse(studioState.activeTable, studioState.page + 1);
});

$("#btn-studio-run-sql")?.addEventListener("click", () => {
  closeSqlAutocomplete();
  runStudioSql();
});
$("#btn-studio-explain-sql")?.addEventListener("click", () => {
  closeSqlAutocomplete();
  runStudioExplain();
});
$("#btn-studio-close-explain")?.addEventListener("click", () => {
  $("#studio-explain-card").hidden = true;
});
$("#btn-studio-fmt-sql")?.addEventListener("click", () => {
  const input = $("#studio-sql-input");
  if (!input.value.trim()) return;
  input.value = formatSqlQuick(input.value);
  input.focus();
});
$("#btn-studio-save-sql")?.addEventListener("click", () => {
  const sql = $("#studio-sql-input").value.trim();
  if (!sql) return toast("请先输入要收藏的只读 SQL");
  const bar = $("#studio-save-sql-bar");
  bar.hidden = !bar.hidden;
  if (!bar.hidden) {
    const m = sql.match(/\bFROM\s+["`]?([A-Za-z_][A-Za-z0-9_]*)["`]?/i);
    $("#studio-save-sql-label").value = m ? `查询 ${m[1]}` : "常用查询";
    $("#studio-save-sql-label").focus();
    $("#studio-save-sql-label").select();
  }
});
$("#btn-studio-save-sql-confirm")?.addEventListener("click", saveCurrentSqlFavorite);
$("#btn-studio-save-sql-cancel")?.addEventListener("click", () => {
  $("#studio-save-sql-bar").hidden = true;
});
$("#studio-save-sql-label")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveCurrentSqlFavorite();
  else if (e.key === "Escape") $("#studio-save-sql-bar").hidden = true;
});
$("#btn-studio-clear-sql")?.addEventListener("click", () => {
  $("#studio-sql-input").value = "";
  closeSqlAutocomplete();
  $("#studio-explain-card").hidden = true;
  $("#studio-save-sql-bar").hidden = true;
  const errBox = $("#studio-sql-error");
  if (errBox) errBox.hidden = true;
  $("#studio-sql-input").focus();
});
$("#studio-sql-input")?.addEventListener("input", () => refreshSqlAutocomplete(false));
$("#studio-sql-input")?.addEventListener("blur", () => setTimeout(closeSqlAutocomplete, 120));
$("#studio-sql-input")?.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    closeSqlAutocomplete();
    runStudioSql();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.code === "Space") {
    e.preventDefault();
    refreshSqlAutocomplete(true);
    return;
  }
  const acOpen = !$("#studio-sql-ac")?.hidden && sqlAcState.items.length > 0;
  if (!acOpen) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    sqlAcState.activeIndex = (sqlAcState.activeIndex + 1) % sqlAcState.items.length;
    renderSqlAutocomplete();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    sqlAcState.activeIndex = (sqlAcState.activeIndex - 1 + sqlAcState.items.length) % sqlAcState.items.length;
    renderSqlAutocomplete();
  } else if (e.key === "Tab" || e.key === "Enter") {
    e.preventDefault();
    acceptSqlSuggestion(sqlAcState.activeIndex);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeSqlAutocomplete();
  }
});

$("#btn-studio-cols-show-all")?.addEventListener("click", () => {
  saveGridPref(getCurrentGridPrefKey(), { hidden: [] });
  renderDataResult(studioState.lastResult);
  toast("已恢复显示全部列");
});
$("#btn-studio-cols-reset-width")?.addEventListener("click", () => {
  saveGridPref(getCurrentGridPrefKey(), { widths: {} });
  closeTopMenus();
  renderDataResult(studioState.lastResult);
  toast("已重置全部列宽");
});
$("#studio-cell-ctx")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-ctx-act]");
  if (!btn || btn.disabled || !activeCellCtx) return;
  const { row, colName, val, allCols } = activeCellCtx;
  const act = btn.dataset.ctxAct;
  closeCellContextMenu();
  if (act === "filter") {
    const str = val === null || val === undefined ? "" : String(val);
    if (!str || str === "[已脱敏]") return toast("该值无法用于关键字筛选");
    $("#studio-search").value = str;
    syncToolbarControls();
    rerunCurrent();
  } else if (act === "sql-filter") {
    if (!studioState.activeTable) return;
    const safeTbl = `"${studioState.activeTable.replace(/"/g, '""')}"`;
    const safeCol = `"${colName.replace(/"/g, '""')}"`;
    const cond = val === null || val === undefined ? `${safeCol} IS NULL` : `${safeCol} = ${formatSqlLiteral(val)}`;
    $("#studio-sql-input").value = `SELECT *\nFROM ${safeTbl}\nWHERE ${cond}\nLIMIT 50;`;
    studioState.workMode = "sql";
    syncToolbarControls();
    runStudioSql();
  } else if (act === "copy-cell") {
    const parsed = parseMaybeJson(val);
    copyText(parsed !== null ? JSON.stringify(parsed, null, 2) : (val ?? ""), ` ${colName}`);
  } else if (act === "copy-insert") {
    copyText(buildInsertSqlForRow(studioState.activeTable || "table", row, allCols), " INSERT SQL");
  } else if (act === "copy-json") {
    copyText(JSON.stringify(row, null, 2), " 整行 JSON");
  } else if (act === "hide-col") {
    const prefKey = getCurrentGridPrefKey();
    const nextHidden = new Set(getGridPref(prefKey).hidden);
    const remaining = allCols.filter((c) => c !== colName && !nextHidden.has(c)).length;
    if (remaining < 1) return toast("至少保留 1 列显示");
    nextHidden.add(colName);
    saveGridPref(prefKey, { hidden: [...nextHidden] });
    renderDataResult(studioState.lastResult);
    toast(`已隐藏列 ${colName}（可在工具栏「列 ▾」恢复）`);
  }
});

$("#btn-studio-export-csv")?.addEventListener("click", () => { closeTopMenus(); exportCurrentRows("csv"); });
$("#btn-studio-export-json")?.addEventListener("click", () => { closeTopMenus(); exportCurrentRows("json"); });
$("#btn-studio-open-d1-edit")?.addEventListener("click", () => { closeTopMenus(); switchTab("d1"); });

function restoreDataToolbarHeading() {
  const src = getActiveSource();
  const res = studioState.lastResult;
  if (studioState.activeItemType === "table" && studioState.activeTable) {
    const tblMeta = src?.tables?.find((t) => t.name === studioState.activeTable);
    const labelPart = tblMeta?.label && tblMeta.label !== studioState.activeTable ? `${tblMeta.label} · ` : "";
    const sortPart = studioState.sortCol ? ` · 按 ${studioState.sortCol} ${studioState.sortDir === "ASC" ? "↑" : "↓"}` : "";
    $("#studio-active-name").textContent = studioState.activeTable;
    $("#studio-meta").textContent = res
      ? `${labelPart}${fmtNum(res.total)} 行 · ${res.duration_ms} ms${sortPart}`
      : (src?.status_text || "");
  } else if (studioState.activeItemType === "view" && studioState.activeViewId) {
    const viewCfg = src?.views?.find((v) => v.id === studioState.activeViewId);
    $("#studio-active-name").textContent = viewCfg?.title || studioState.activeViewId;
    $("#studio-meta").textContent = res ? `${fmtNum(res.total_returned)} 条 · ${res.duration_ms} ms` : "";
  }
}

document.querySelectorAll("[data-work-mode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.workMode;
    studioState.workMode = mode;
    syncToolbarControls();
    updatePager();
    if (mode === "schema") {
      renderSchemaView();
    } else if (mode === "sql") {
      $("#studio-active-name").textContent = studioState.activeTable ? `只读 SQL · ${studioState.activeTable}` : "只读 SQL 查询";
      $("#studio-meta").textContent = "Ctrl+Enter 执行 · 仅允许 SELECT / WITH";
      if (!$("#studio-sql-input").value.trim() && studioState.activeTable) {
        $("#studio-sql-input").value = `SELECT * FROM "${studioState.activeTable}" LIMIT 50;`;
      }
      renderDataResult(studioState.lastResult);
      requestAnimationFrame(() => $("#studio-sql-input")?.focus());
    } else {
      restoreDataToolbarHeading();
      if (!studioState.lastResult && studioState.activeTable) {
        runTableBrowse(studioState.activeTable, studioState.page || 1);
      } else {
        renderDataResult(studioState.lastResult);
      }
    }
  });
});

document.querySelectorAll("[data-studio-layout]").forEach((btn) => {
  btn.addEventListener("click", () => {
    studioState.layout = btn.dataset.studioLayout;
    studioState.userLockedLayout = true;
    syncToolbarControls();
    renderDataResult(studioState.lastResult);
  });
});

$("#btn-studio-close-inspector")?.addEventListener("click", () => {
  $("#studio-inspector").hidden = true;
  studioState.inspectedRowIndex = -1;
  studioState.inspectorCreateMode = false;
  studioState.pendingMutation = null;
  document.querySelectorAll(".db-data-table tbody tr.selected").forEach((r) => r.classList.remove("selected"));
});
$("#btn-studio-edit-lock")?.addEventListener("click", toggleStudioEditLock);
$("#btn-inspector-toggle-lock")?.addEventListener("click", toggleStudioEditLock);
$("#btn-studio-add-row")?.addEventListener("click", openCreateRowInspector);
$("#btn-mut-save")?.addEventListener("click", () =>
  requestMutationPreview(studioState.inspectorCreateMode ? "insert" : "update")
);
$("#btn-mut-delete")?.addEventListener("click", () => requestMutationPreview("delete"));
$("#btn-mut-reset")?.addEventListener("click", () => {
  if (studioState.inspectorCreateMode) openCreateRowInspector();
  else if (studioState.inspectedRow) renderInspectorFields(studioState.inspectedRow);
});
$("#btn-mut-cancel-preview")?.addEventListener("click", () => {
  studioState.pendingMutation = null;
  $("#studio-mut-preview").hidden = true;
});
$("#btn-mut-confirm")?.addEventListener("click", confirmPendingMutation);
$("#btn-studio-row-prev")?.addEventListener("click", () => selectTableRow(studioState.inspectedRowIndex - 1));
$("#btn-studio-row-next")?.addEventListener("click", () => selectTableRow(studioState.inspectedRowIndex + 1));
$("#btn-studio-copy-row")?.addEventListener("click", () => {
  if (studioState.inspectedRow) copyText(JSON.stringify(studioState.inspectedRow, null, 2), "整行 JSON");
});
document.querySelectorAll("[data-inspector-mode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    studioState.inspectorMode = btn.dataset.inspectorMode;
    applyInspectorMode();
  });
});

/* Command Palette Events */
$("#btn-cmdk-open")?.addEventListener("click", openCmdK);
$("#cmdk-overlay")?.addEventListener("click", (e) => {
  if (e.target === $("#cmdk-overlay")) closeCmdK();
});
$("#cmdk-input")?.addEventListener("input", (e) => {
  cmdkState.activeIndex = 0;
  cmdkState.items = buildCmdKItems(e.target.value);
  renderCmdK();
});
$("#cmdk-input")?.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (cmdkState.items.length) {
      cmdkState.activeIndex = (cmdkState.activeIndex + 1) % cmdkState.items.length;
      renderCmdK();
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (cmdkState.items.length) {
      cmdkState.activeIndex = (cmdkState.activeIndex - 1 + cmdkState.items.length) % cmdkState.items.length;
      renderCmdK();
    }
  } else if (e.key === "Enter") {
    e.preventDefault();
    const target = cmdkState.items[cmdkState.activeIndex];
    if (target) {
      closeCmdK();
      target.run();
    }
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeCmdK();
  }
});

/* Global Keyboard Shortcuts: Ctrl+K, Inspector ↑/↓, Esc */
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if ($("#cmdk-overlay")?.hidden) openCmdK();
    else closeCmdK();
    return;
  }
  if (e.key === "Escape") {
    if (!$("#studio-cell-ctx")?.hidden) { closeCellContextMenu(); return; }
    if (!$("#migrate-modal")?.hidden) { closeMigrateWizard(); return; }
    if (!$("#new-project-modal")?.hidden) { closeNewProjectModal(); return; }
    if (!$("#cmdk-overlay")?.hidden) { closeCmdK(); return; }
    if (!$("#studio-add-source-card")?.hidden) { $("#studio-add-source-card").hidden = true; return; }
    if (!$("#studio-inspector")?.hidden) { $("#btn-studio-close-inspector")?.click(); return; }
  }
  const tag = (document.activeElement?.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (!$("#studio-inspector")?.hidden && studioState.inspectedRowIndex >= 0) {
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      selectTableRow(studioState.inspectedRowIndex + 1);
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      selectTableRow(studioState.inspectedRowIndex - 1);
    }
  }
});

$("#studio-autorefresh")?.addEventListener("change", (e) => {
  clearInterval(studioState.timer);
  studioState.timer = null;
  if (e.target.checked) {
    studioState.timer = setInterval(() => {
      if (document.body.dataset.mode === "studio") rerunCurrent(true);
    }, 15000);
    toast("已开启 15 秒自动刷新");
  }
});

$("#btn-studio-patrol")?.addEventListener("click", async () => {
  closeTopMenus();
  if (!state.activeProject) return toast("请先选择一个项目");
  toast("正在巡检…");
  try {
    const res = await api(`/api/projects/${encodeURIComponent(state.activeProject.id)}/patrol`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    $("#studio-patrol-text").textContent = res.message;
    $("#studio-patrol-banner").hidden = false;
    toast(res.status === "ok" ? "巡检通过" : `发现 ${res.alerts.length} 项提醒`);
  } catch (err) {
    toast(`巡检失败：${err.message}`);
  }
});
$("#btn-studio-close-patrol")?.addEventListener("click", () => { $("#studio-patrol-banner").hidden = true; });

$("#btn-studio-mcp")?.addEventListener("click", async () => {
  closeTopMenus();
  const snippet = JSON.stringify(
    {
      mcpServers: {
        "cf-cockpit": {
          command: "node",
          args: ["G:/AICODE/202611_nicePro/apps/cockpit/bin/cf-cockpit-mcp.mjs"],
          env: { CF_COCKPIT_URL: location.origin },
        },
      },
    },
    null,
    2
  );
  copyText(snippet, " MCP Server 配置");
});

document.addEventListener("click", (e) => {
  if (!$("#studio-cell-ctx")?.hidden && !$("#studio-cell-ctx").contains(e.target)) {
    closeCellContextMenu();
  }
  document.querySelectorAll("details.more-menu[open]").forEach((d) => {
    if (!d.contains(e.target)) d.open = false;
  });
});

initSidebarResize();
