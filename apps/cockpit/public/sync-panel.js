import { $, api, esc, fmtBytes, toast } from "./core.js";

/* ==================== 1. SYNC & BACKUP ==================== */
export async function loadSyncHistory() {
  const wrap = $("#sync-history-wrap");
  try {
    const { history } = await api("/api/sync/history");
    if (!history.length) { wrap.textContent = "暂无运维同步记录"; return; }
    const tbl = document.createElement("table");
    tbl.innerHTML = `<thead><tr><th>时间</th><th>类型</th><th>目标</th><th>结果</th><th>摘要</th><th>耗时</th></tr></thead><tbody></tbody>`;
    const tbody = tbl.querySelector("tbody");
    for (const h of history.slice(0, 50)) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${esc((h.created_at || "").slice(0, 19).replace("T", " "))}</td>
        <td>${esc(h.kind)}</td>
        <td>${esc(h.target)}</td>
        <td style="color:${h.status === "ok" ? "var(--ok)" : "var(--danger)"}">${esc(h.status)}</td>
        <td>${esc(h.summary)}</td>
        <td>${h.duration_ms ?? 0} ms</td>`;
      tbody.append(tr);
    }
    wrap.textContent = "";
    wrap.append(tbl);
  } catch (e) { wrap.textContent = e.message; }
}

export async function loadBackupsDropdown() {
  const sel = $("#sync-backup-select");
  try {
    const { files } = await api("/api/backups");
    sel.textContent = "";
    for (const f of files) {
      const opt = document.createElement("option");
      opt.value = f.name;
      opt.textContent = `${f.name} (${fmtBytes(f.size)})`;
      sel.append(opt);
    }
    if (!files.length) sel.innerHTML = `<option value="">（尚无本地 D1 备份）</option>`;
  } catch {}
}

$("#btn-reload-sync-hist").onclick = () => { loadSyncHistory(); loadBackupsDropdown(); };

$("#btn-r2-diff").onclick = async () => {
  const out = $("#sync-diff-out");
  out.textContent = "正在扫描本地目录与 R2 云端对象…";
  try {
    const d = await api("/api/sync/r2/diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        local_dir: $("#sync-local-dir").value.trim(),
        bucket: $("#sync-r2-bucket").value,
        prefix: $("#sync-r2-prefix").value.trim(),
      }),
    });
    out.textContent =
      `本地 ${d.local_count} 个 | 云端 ${d.remote_count} 个 | 一致 ${d.unchanged_count} 个\n` +
      `待上传 (本地→R2)：${d.to_upload.length} 个` +
      (d.to_upload.length ? `  示例：${d.to_upload.slice(0, 3).map((x) => x.rel).join(", ")}` : "") + "\n" +
      `待拉取 (R2→本地)：${d.to_download.length} 个` +
      (d.to_download.length ? `  示例：${d.to_download.slice(0, 3).map((x) => x.rel).join(", ")}` : "");
  } catch (e) { out.textContent = `对比失败：${e.message}`; }
};

async function runR2Sync(direction) {
  const label = direction === "push" ? "本地 → R2 增量上传" : "R2 → 本地增量拉取";
  toast(`开始执行：${label}…`);
  try {
    const res = await api("/api/sync/r2/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        local_dir: $("#sync-local-dir").value.trim(),
        bucket: $("#sync-r2-bucket").value,
        prefix: $("#sync-r2-prefix").value.trim(),
        direction,
      }),
    });
    toast(`${label}完成：传输 ${res.transferred} 个，跳过 ${res.skipped} 个`);
    loadSyncHistory();
  } catch (e) { toast(`同步失败：${e.message}`); }
}

$("#btn-r2-push").onclick = () => runR2Sync("push");
$("#btn-r2-pull").onclick = () => runR2Sync("pull");

$("#btn-sync-d1-backup").onclick = async () => {
  const sel = $("#sync-d1-select");
  const dbId = sel.value;
  if (!dbId) return;
  toast("正在全量分页导出 D1 快照…");
  try {
    const res = await api(`/api/d1/${encodeURIComponent(dbId)}/backup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: sel.selectedOptions[0]?.dataset.name || dbId,
        r2_bucket: $("#sync-d1-r2").value,
      }),
    });
    toast(`备份完成：${res.filename}`);
    loadBackupsDropdown();
    loadSyncHistory();
  } catch (e) { toast(e.message); }
};

$("#btn-sync-d1-restore").onclick = async () => {
  const dbId = $("#sync-d1-select").value;
  const filename = $("#sync-backup-select").value;
  const mode = $("#sync-restore-mode").value === "replace" ? "replace" : "merge";
  if (!dbId || !filename) return toast("请先选择 D1 库与备份文件");
  const confirmText = mode === "replace"
    ? `危险操作：将先清空目标表再把 ${filename} 写回线上 D1，快照之后的全部变更将被抹除。确认？`
    : `确认将 ${filename} 以 upsert 方式合并（INSERT OR REPLACE）到线上 D1？快照后新增的行会保留。`;
  if (!confirm(confirmText)) return;
  toast(`正在以${mode === "replace" ? "完全覆盖" : "合并"}模式恢复 D1，请稍候…`);
  try {
    const res = await api(`/api/d1/${encodeURIComponent(dbId)}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, mode }),
    });
    toast(`恢复成功：写入 ${res.restored_rows} 行`);
    loadSyncHistory();
  } catch (e) { toast(`恢复失败：${e.message}`); }
};

$("#btn-tt-check").onclick = async () => {
  const dbId = $("#sync-d1-select").value;
  if (!dbId) return;
  const ts = $("#tt-timestamp").value.trim();
  const qs = ts ? `?timestamp=${encodeURIComponent(ts)}` : "";
  try {
    const { bookmark } = await api(`/api/d1/${encodeURIComponent(dbId)}/bookmark${qs}`);
    $("#tt-out").textContent = `书签：${bookmark.bookmark || JSON.stringify(bookmark)}`;
  } catch (e) { $("#tt-out").textContent = `查询失败：${e.message}`; }
};

$("#btn-tt-restore").onclick = async () => {
  const dbId = $("#sync-d1-select").value;
  const ts = $("#tt-timestamp").value.trim();
  if (!dbId || !ts) return toast("请输入目标 ISO 时间戳");
  if (!confirm(`危险操作：确定将线上 D1 回滚到 ${ts}？`)) return;
  try {
    await api(`/api/d1/${encodeURIComponent(dbId)}/time-travel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timestamp: ts }),
    });
    toast("D1 Time Travel 恢复已执行");
    loadSyncHistory();
  } catch (e) { toast(e.message); }
};
