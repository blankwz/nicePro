import { $, api, esc, fmtBytes, state, toast } from "./core.js";

/* ==================== 3. D1 DATA EXPLORER ==================== */
export async function loadD1List() {
  const { databases } = await api("/api/d1");
  state.databases = databases;
  for (const sel of [$("#d1-select"), $("#sync-d1-select"), $("#pf-d1")]) {
    sel.innerHTML = sel.id === "pf-d1" ? `<option value="">（无）</option>` : "";
    for (const db of databases) {
      const opt = document.createElement("option");
      opt.value = db.uuid;
      opt.dataset.name = db.name;
      opt.textContent = `${db.name} (${fmtBytes(db.file_size)})`;
      sel.append(opt);
    }
  }
  if (state.activeProject) $("#d1-select").value = state.activeProject.d1_id || "";
  if (databases.length && $("#d1-select").value) loadD1Tables();
  loadSqlHistory();
}

export async function loadD1Tables() {
  const dbId = $("#d1-select").value;
  if (!dbId) return;
  const box = $("#d1-tables");
  box.textContent = "加载表结构与行数…";
  try {
    const { tables } = await api(`/api/d1/${encodeURIComponent(dbId)}/tables`);
    if ($("#d1-select").value !== dbId) return;
    box.textContent = "";
    const tableDocs = state.activeProject?.schema_docs?.tables || {};
    for (const t of tables) {
      const doc = tableDocs[t.name];
      const btn = document.createElement("button");
      btn.className = "list-item";
      btn.dataset.table = t.name;
      btn.classList.toggle("active", state.d1Table === t.name);
      btn.title = doc?.description || t.name;
      btn.innerHTML = `
        <div style="display:flex;justify-content:space-between;gap:6px">
          <b>${esc(t.name)}</b>
          ${doc?.label ? `<span class="tbl-doc-badge">${esc(doc.label)}</span>` : ""}
        </div>
        <small>${t.row_count >= 0 ? `${t.row_count} 行` : t.type}${doc?.description ? ` · ${esc(doc.description)}` : ""}</small>`;
      btn.onclick = () => {
        state.d1Table = t.name;
        document.querySelectorAll("#d1-tables .list-item").forEach((item) => item.classList.toggle("active", item.dataset.table === t.name));
        state.d1Page = 1;
        $("#d1-search").value = "";
        loadTablePage();
      };
      box.append(btn);
    }
  } catch (e) { if ($("#d1-select").value === dbId) box.textContent = e.message; }
}

export async function loadTablePage() {
  const dbId = $("#d1-select").value;
  if (!dbId || !state.d1Table) return;
  const search = $("#d1-search").value.trim();
  const qs = new URLSearchParams({
    page: String(state.d1Page),
    limit: String(state.d1Limit),
  });
  if (search) qs.set("search", search);
  $("#d1-meta").textContent = "查询中…";
  try {
    const d = await api(`/api/d1/${encodeURIComponent(dbId)}/table/${encodeURIComponent(state.d1Table)}/rows?${qs}`);
    if ($("#d1-select").value !== dbId || state.d1Table !== d.table) return;
    state.d1Pk = d.pk;
    state.d1Total = d.total;
    $("#d1-meta").textContent = `表 ${d.table} · 共 ${d.total} 行 · 耗时 ${d.meta?.duration ? d.meta.duration.toFixed(1) : "?"} ms（点击任意行右侧检视/编辑 JSON）`;
    const pages = Math.max(1, Math.ceil(d.total / state.d1Limit));
    $("#d1-pager").hidden = false;
    $("#d1-page-info").textContent = `${state.d1Page} / ${pages}`;
    $("#btn-d1-prev").disabled = state.d1Page <= 1;
    $("#btn-d1-next").disabled = state.d1Page >= pages;
    renderD1Rows(d.rows, true);
  } catch (e) { $("#d1-meta").textContent = `失败：${e.message}`; }
}

function renderD1Rows(rows, clickable = false) {
  const wrap = $("#d1-result");
  wrap.textContent = "";
  if (!rows.length) { wrap.textContent = "（无记录）"; return; }
  const cols = Object.keys(rows[0]);
  const tbl = document.createElement("table");
  tbl.innerHTML = `<thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody></tbody>`;
  const tbody = tbl.querySelector("tbody");
  for (const r of rows) {
    const tr = document.createElement("tr");
    if (clickable) {
      tr.className = "clickable";
      tr.onclick = () => openRowDrawer(r);
    }
    for (const c of cols) {
      const td = document.createElement("td");
      const val = r[c];
      td.textContent = typeof val === "object" && val !== null ? JSON.stringify(val) : String(val ?? "");
      td.title = td.textContent;
      tr.append(td);
    }
    tbody.append(tr);
  }
  wrap.append(tbl);
}

function openRowDrawer(row) {
  state.d1Row = row;
  const box = $("#row-drawer-fields");
  box.textContent = "";
  for (const [k, v] of Object.entries(row)) {
    const lbl = document.createElement("label");
    lbl.textContent = k === state.d1Pk ? `${k} (PK)` : k;
    const ta = document.createElement("textarea");
    ta.dataset.col = k;
    ta.disabled = k === state.d1Pk;
    let text = v === null || v === undefined ? "" : String(v);
    if (text.startsWith("{") || text.startsWith("[")) {
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
        ta.style.minHeight = "180px";
      } catch {}
    }
    ta.value = text;
    lbl.append(ta);
    box.append(lbl);
  }
  $("#row-drawer").hidden = false;
  $("#row-drawer").scrollIntoView({ block: "nearest", inline: "nearest" });
}

$("#btn-drawer-close").onclick = () => { $("#row-drawer").hidden = true; };
$("#btn-row-save").onclick = async () => {
  const dbId = $("#d1-select").value;
  if (!dbId || !state.d1Table || !state.d1Row || !state.d1Pk) return;
  const updates = {};
  for (const ta of $("#row-drawer-fields").querySelectorAll("textarea")) {
    if (ta.disabled) continue;
    let val = ta.value;
    // 若原始值是紧凑 JSON，保存前校验合法性
    const orig = String(state.d1Row[ta.dataset.col] ?? "");
    if (orig.startsWith("{") || orig.startsWith("[")) {
      try { val = JSON.stringify(JSON.parse(val)); } catch (e) {
        return toast(`字段 ${ta.dataset.col} 不是合法 JSON：${e.message}`);
      }
    } else if (val === "" && state.d1Row[ta.dataset.col] === null) {
      // 原值为 NULL 且未输入新内容时保持 NULL，而不是悄悄变成空字符串
      val = null;
    }
    updates[ta.dataset.col] = val;
  }
  try {
    await api(`/api/d1/${encodeURIComponent(dbId)}/table/${encodeURIComponent(state.d1Table)}/row`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pk_col: state.d1Pk, pk_val: state.d1Row[state.d1Pk], updates }),
    });
    toast("已保存回云端 D1");
    loadTablePage();
  } catch (e) { toast(e.message); }
};

$("#btn-row-del").onclick = async () => {
  const dbId = $("#d1-select").value;
  if (!dbId || !state.d1Table || !state.d1Row || !state.d1Pk) return;
  if (!confirm(`确认从云端删除 ${state.d1Pk}=${state.d1Row[state.d1Pk]}？`)) return;
  try {
    await api(`/api/d1/${encodeURIComponent(dbId)}/table/${encodeURIComponent(state.d1Table)}/row`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pk_col: state.d1Pk, pk_val: state.d1Row[state.d1Pk] }),
    });
    $("#row-drawer").hidden = true;
    toast("已删除");
    loadTablePage();
  } catch (e) { toast(e.message); }
};

export async function runCustomSql() {
  const dbId = $("#d1-select").value;
  const sql = $("#d1-sql").value.trim();
  if (!dbId || !sql) return;
  $("#d1-pager").hidden = true;
  $("#d1-meta").textContent = "执行中…";
  try {
    const { result } = await api(`/api/d1/${encodeURIComponent(dbId)}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql }),
    });
    $("#d1-meta").textContent = `返回 ${(result.results || []).length} 行 · 耗时 ${result.meta?.duration ? result.meta.duration.toFixed(1) : "?"} ms`;
    renderD1Rows(result.results || [], false);
    loadSqlHistory();
  } catch (e) { $("#d1-meta").textContent = `错误：${e.message}`; }
}

async function loadSqlHistory() {
  const box = $("#sql-history");
  try {
    const { history } = await api("/api/sql/history");
    box.textContent = "";
    for (const h of history.slice(0, 12)) {
      const btn = document.createElement("button");
      btn.className = "list-item";
      btn.innerHTML = `<small>${esc(h.sql)}</small>`;
      btn.onclick = () => { $("#d1-sql").value = h.sql; runCustomSql(); };
      box.append(btn);
    }
  } catch {}
}

$("#d1-select").onchange = () => {
  state.d1Table = "";
  $("#row-drawer").hidden = true;
  $("#d1-pager").hidden = true;
  $("#d1-result").textContent = "选择数据表以浏览项目数据";
  $("#d1-meta").textContent = "点击左侧表浏览数据";
  loadD1Tables();
};
$("#btn-d1-search").onclick = () => { state.d1Page = 1; loadTablePage(); };
$("#btn-d1-prev").onclick = () => { if (state.d1Page > 1) { state.d1Page--; loadTablePage(); } };
$("#btn-d1-next").onclick = () => { state.d1Page++; loadTablePage(); };
$("#btn-d1-run").onclick = runCustomSql;
$("#d1-sql").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") runCustomSql(); });
$("#btn-d1-csv").onclick = () => {
  if (!state.d1Table) return toast("先点左侧一张表");
  location.href = `/api/d1/${encodeURIComponent($("#d1-select").value)}/table/${encodeURIComponent(state.d1Table)}/export?format=csv`;
};
$("#btn-d1-json").onclick = () => {
  if (!state.d1Table) return toast("先点左侧一张表");
  location.href = `/api/d1/${encodeURIComponent($("#d1-select").value)}/table/${encodeURIComponent(state.d1Table)}/export?format=json`;
};
