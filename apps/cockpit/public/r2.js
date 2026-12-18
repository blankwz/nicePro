import { $, api, esc, fmtBytes, state, toast } from "./core.js";

/* ==================== 4. R2 ==================== */
export async function loadR2Buckets() {
  const { buckets } = await api("/api/r2");
  state.buckets = buckets;
  for (const sel of [$("#r2-select"), $("#sync-r2-bucket"), $("#sync-d1-r2"), $("#pf-r2")]) {
    sel.innerHTML =
      sel.id === "sync-d1-r2"
        ? `<option value="">仅备份到本地</option>`
        : sel.id === "pf-r2"
        ? `<option value="">（无）</option>`
        : "";
    for (const b of buckets) {
      const opt = document.createElement("option");
      opt.value = b.name;
      opt.textContent = sel.id === "sync-d1-r2" ? `本地 + R2 (${b.name})` : b.name;
      sel.append(opt);
    }
  }
  if (state.activeProject) $("#r2-select").value = state.activeProject.r2_bucket || "";
  if (buckets.length && $("#r2-select").value) loadR2Objects(false);
}

let r2Revision = 0;
export async function loadR2Objects(append = false) {
  const bucket = $("#r2-select").value;
  if (!bucket) return;
  const revision = ++r2Revision;
  const prefix = $("#r2-prefix").value.trim();
  const wrap = $("#r2-objects");
  if (!append) {
    state.r2Objects = [];
    state.r2Cursor = null;
    wrap.textContent = "加载中…";
    api(`/api/r2/${encodeURIComponent(bucket)}/summary`).then((u) => {
      if ($("#r2-select").value !== bucket) return;
      $("#r2-usage").innerHTML = `
        <div class="stat-pill">全桶对象容量 <b>${u.complete ? "" : "≥ "}${fmtBytes(u.storage_bytes)}</b></div>
        <div class="stat-pill">对象总数 <b>${u.complete ? "" : "≥ "}${u.object_count}</b></div>
        <div class="stat-pill">对象列举状态 <b>${u.complete ? "完整" : "部分"}</b></div>`;
    }).catch(() => { if ($("#r2-select").value === bucket) $("#r2-usage").textContent = "用量暂不可用，可刷新凭据后重试"; });
  }
  try {
    const qs = new URLSearchParams({ per_page: "100" });
    if (prefix) qs.set("prefix", prefix);
    if (append && state.r2Cursor) qs.set("cursor", state.r2Cursor);
    const { objects, cursor, is_truncated } = await api(`/api/r2/${encodeURIComponent(bucket)}/objects?${qs}`);
    if (revision !== r2Revision || $("#r2-select").value !== bucket || $("#r2-prefix").value.trim() !== prefix) return;
    state.r2Objects.push(...objects);
    state.r2Cursor = is_truncated ? cursor : null;
    if (!state.r2Objects.length) { wrap.textContent = "当前前缀下无文件"; return; }
    const tbl = document.createElement("table");
    tbl.innerHTML = `<thead><tr><th>Key（已载入 ${state.r2Objects.length} 项）</th><th>大小</th><th>更新时间</th><th>操作</th></tr></thead><tbody></tbody>`;
    const tbody = tbl.querySelector("tbody");
    for (const o of state.r2Objects) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td style="cursor:pointer;color:var(--accent)">${esc(o.key)}</td>
        <td>${fmtBytes(o.size)}</td>
        <td>${esc((o.last_modified || "").slice(0, 19).replace("T", " "))}</td>
        <td></td>`;
      tr.firstElementChild.onclick = () => previewR2(bucket, o.key);
      const del = document.createElement("button");
      del.className = "btn sm danger";
      del.textContent = "删除";
      del.onclick = async () => {
        if (!confirm(`确认删除 ${o.key}？`)) return;
        try {
          await api(`/api/r2/${encodeURIComponent(bucket)}/object?key=${encodeURIComponent(o.key)}`, { method: "DELETE" });
          toast("已删除");
          loadR2Objects(false);
        } catch (e) { toast(`删除失败：${e.message}`); }
      };
      tr.lastElementChild.append(del);
      tbody.append(tr);
    }
    wrap.textContent = "";
    wrap.append(tbl);
    if (state.r2Cursor) {
      const more = document.createElement("button");
      more.className = "btn";
      more.style.marginTop = "10px";
      more.textContent = "加载更多对象…";
      more.onclick = () => loadR2Objects(true);
      wrap.append(more);
    }
  } catch (e) { if (revision === r2Revision && $("#r2-select").value === bucket) wrap.textContent = `加载失败：${e.message}`; }
}

async function previewR2(bucket, key) {
  const box = $("#r2-preview");
  const url = `/api/r2/${encodeURIComponent(bucket)}/object?key=${encodeURIComponent(key)}`;
  box.innerHTML = `<p style="margin-bottom:8px"><a href="${url}" download style="color:var(--accent)">下载 ${esc(key)}</a></p>`;
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(key)) {
    const img = document.createElement("img");
    img.src = url;
    box.append(img);
  } else if (/\.(json|txt|md|html|css|js|xml|sql|csv)$/i.test(key)) {
    const r = await fetch(url);
    if (!r.ok) { box.append(document.createTextNode(`读取失败 HTTP ${r.status}`)); return; }
    const pre = document.createElement("pre");
    pre.textContent = (await r.text()).slice(0, 20000);
    box.append(pre);
  } else {
    box.append(document.createTextNode("二进制文件，请点击上方链接下载。"));
  }
}

$("#r2-select").onchange = () => loadR2Objects(false);
$("#btn-r2-load").onclick = () => loadR2Objects(false);
$("#r2-upload").onchange = async (e) => {
  const file = e.target.files?.[0];
  const bucket = $("#r2-select").value;
  if (!file || !bucket) return;
  const prefix = $("#r2-prefix").value.trim().replace(/^\/+|\/+$/g, "");
  const key = prefix ? `${prefix}/${file.name}` : file.name;
  try {
    await api(`/api/r2/${encodeURIComponent(bucket)}/object?key=${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    toast(`已上传 ${key}`);
    loadR2Objects(false);
  } catch (err) { toast(`上传失败：${err.message}`); }
  e.target.value = "";
};
