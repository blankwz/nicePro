import { $, api, esc, state, toast } from "./core.js";
import { renderOverview } from "./overview.js";
import { loadSyncHistory } from "./sync-panel.js";

/* ==================== 2. WORKERS, DEPLOY & SECRETS ==================== */
export async function loadWorkers() {
  const box = $("#workers-list");
  box.textContent = "加载中…";
  try {
    const { workers } = await api("/api/workers");
    state.workers = workers;
    $("#workers-count").textContent = workers.length;
    $("#workers-count").hidden = false;
    box.textContent = "";
    const logSel = $("#log-worker-select");
    const pfSel = $("#pf-worker");
    logSel.textContent = "";
    pfSel.innerHTML = `<option value="">（无）</option>`;
    for (const w of workers) {
      const btn = document.createElement("button");
      btn.className = "list-item";
      btn.dataset.w = w.id;
      btn.innerHTML = `<b>${esc(w.id)}</b><small>${esc((w.modified_on || "").slice(0, 19).replace("T", " "))}</small>`;
      btn.onclick = () => selectWorker(w.id);
      box.append(btn);

      for (const s of [logSel, pfSel]) {
        const opt = document.createElement("option");
        opt.value = w.id;
        opt.textContent = w.id;
        s.append(opt);
      }
    }
  } catch (e) { box.textContent = `加载失败：${e.message}`; throw e; }
}

export async function selectWorker(name) {
  state.activeWorker = name;
  document.querySelectorAll("#workers-list .list-item").forEach((b) =>
    b.classList.toggle("active", b.dataset.w === name)
  );
  $("#worker-detail-title").textContent = `Worker: ${name}`;
  const matchedProj = state.projects.find((p) => p.worker_name === name);
  if (matchedProj?.local_worker_dir) $("#deploy-dir").value = matchedProj.local_worker_dir;

  const box = $("#worker-versions");
  box.textContent = "加载历史版本…";
  loadWorkerSecrets(name);
  try {
    const { versions, deployments } = await api(`/api/workers/${encodeURIComponent(name)}/versions`);
    if (state.activeWorker !== name) return;
    const livePct = new Map();
    const latestDep = deployments?.[0];
    if (latestDep) {
      for (const v of latestDep.versions || []) livePct.set(v.version_id, v.percentage);
    }
    const tbl = document.createElement("table");
    tbl.innerHTML = `<thead><tr><th>Version ID</th><th>创建时间</th><th>说明</th><th>流量</th><th>操作</th></tr></thead><tbody></tbody>`;
    const tbody = tbl.querySelector("tbody");
    for (const v of versions) {
      const pct = livePct.get(v.id) || 0;
      const tr = document.createElement("tr");
      const msg = v.annotations?.["workers/message"] || v.metadata?.source || "";
      tr.innerHTML = `
        <td>${esc(v.id?.slice(0, 12))}…</td>
        <td>${esc((v.metadata?.created_on || "").slice(0, 19).replace("T", " "))}</td>
        <td>${esc(msg)}</td>
        <td>${pct ? `<span style="color:var(--ok)">● ${pct}%</span>` : "0%"}</td>
        <td></td>`;
      const td = tr.lastElementChild;
      if (pct < 100) {
        const rb = document.createElement("button");
        rb.className = "btn sm";
        rb.textContent = "100% 回滚";
        rb.onclick = async () => {
          if (!confirm(`确定将 ${name} 100% 回滚到 ${v.id}？`)) return;
          try {
            await api(`/api/workers/${encodeURIComponent(name)}/rollback`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ version_id: v.id }),
            });
            toast("回滚已生效");
            selectWorker(name);
          } catch (e) { toast(`回滚失败：${e.message}`); }
        };
        td.append(rb);
      }
      tbody.append(tr);
    }
    box.textContent = "";
    box.append(tbl);
  } catch (e) { if (state.activeWorker === name) box.textContent = `加载失败：${e.message}`; }
}

async function loadWorkerSecrets(name) {
  const box = $("#worker-secrets");
  box.textContent = "读取 Secrets…";
  try {
    const { secrets } = await api(`/api/workers/${encodeURIComponent(name)}/secrets`);
    if (state.activeWorker !== name) return;
    box.textContent = "";
    for (const s of secrets) {
      const chip = document.createElement("span");
      chip.className = "sec-chip";
      chip.innerHTML = `${esc(s.name)} <button class="btn sm danger" style="padding:1px 6px" aria-label="删除密钥 ${esc(s.name)}">×</button>`;
      chip.querySelector("button").onclick = async () => {
        if (!confirm(`删除 Secret ${s.name}？`)) return;
        try {
          await api(`/api/workers/${encodeURIComponent(name)}/secrets/${encodeURIComponent(s.name)}`, { method: "DELETE" });
          toast(`已删除 ${s.name}`);
          loadWorkerSecrets(name);
        } catch (e) { toast(`删除失败：${e.message}`); }
      };
      box.append(chip);
    }
    if (!secrets.length) box.textContent = "暂无已配置 Secret";
  } catch (e) { if (state.activeWorker === name) box.textContent = e.message; }
}

$("#btn-sec-put").onclick = async () => {
  if (!state.activeWorker) return toast("先选择一个 Worker");
  try {
    await api(`/api/workers/${encodeURIComponent(state.activeWorker)}/secrets`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: $("#sec-name").value.trim(), text: $("#sec-val").value }),
    });
    $("#sec-name").value = "";
    $("#sec-val").value = "";
    toast("Secret 已写入");
    loadWorkerSecrets(state.activeWorker);
  } catch (e) { toast(e.message); }
};

let deployStream = null;
$("#btn-deploy-run").onclick = async () => {
  const worker = state.activeWorker;
  const dir = $("#deploy-dir").value.trim();
  const msg = $("#deploy-msg").value.trim();
  if (!worker || !dir) return toast("请先选择 Worker 并填写本地目录");
  const con = $("#deploy-console");
  con.hidden = false;
  con.textContent = "正在启动 wrangler deploy…\n";
  const qs = new URLSearchParams({ dir });
  if (msg) qs.set("message", msg);
  // 部署端点要求一次性令牌（防跨站触发）；连续点击时先关旧流，避免输出交错。
  try {
    const { token } = await api("/api/sse-token");
    qs.set("token", token);
  } catch (e) { return toast(`无法获取部署令牌：${e.message}`); }
  if (deployStream) deployStream.close();
  const src = new EventSource(`/api/workers/${encodeURIComponent(worker)}/deploy/stream?${qs}`);
  deployStream = src;
  src.addEventListener("line", (e) => {
    con.textContent += e.data + "\n";
    con.scrollTop = con.scrollHeight;
  });
  src.addEventListener("done", (e) => {
    const d = JSON.parse(e.data);
    src.close();
    if (deployStream === src) deployStream = null;
    toast(d.ok ? "部署成功！" : `部署失败 (exit ${d.exit_code})`);
    selectWorker(worker);
    loadSyncHistory();
  });
  src.onerror = () => { src.close(); if (deployStream === src) deployStream = null; };
};

$("#btn-reload-workers").onclick = async () => {
  try {
    await loadWorkers();
    state.resourceStatus.workers = "ready";
    if (state.activeWorker) selectWorker(state.activeWorker);
    renderOverview();
  } catch (error) { toast(`刷新失败：${error.message}`); }
};
