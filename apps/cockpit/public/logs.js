import { $, api, toast } from "./core.js";

/* ==================== 5. LOGS & 24H METRICS ==================== */
export let es = null;

function appendLogLine(entry) {
  if ($("#log-only-err").checked && !entry.is_error) return;
  const line = document.createElement("div");
  line.className = `log-line${entry.is_error ? " err" : ""}`;
  const ts = new Date(entry.timestamp).toLocaleTimeString();
  const statusStr = entry.status ? ` ${entry.status}` : "";
  line.textContent = `[${ts}] [${entry.outcome}${statusStr}] ${entry.method} ${entry.url}`;
  line.onclick = () => {
    $("#log-detail").textContent = JSON.stringify(entry.raw || entry, null, 2);
  };
  const box = $("#log-console");
  box.append(line);
  box.scrollTop = box.scrollHeight;
}

export async function loadWorkerMetrics() {
  const w = $("#log-worker-select").value;
  if (!w) return;
  try {
    const m = await api(`/api/logs/${encodeURIComponent(w)}/metrics`);
    if ($("#log-worker-select").value !== w) return;
    $("#worker-metrics").innerHTML = `
      <div class="stat-pill">24h 请求数 <b>${m.requests}</b></div>
      <div class="stat-pill${m.errors ? " err" : ""}">错误数 <b>${m.errors}</b> (${m.error_rate}%)</div>
      <div class="stat-pill">子请求 <b>${m.subrequests}</b></div>
      <div class="stat-pill">CPU P50 / P99 <b>${m.cpu_p50_ms} / ${m.cpu_p99_ms} ms</b></div>`;
  } catch { if ($("#log-worker-select").value === w) $("#worker-metrics").textContent = "24h 指标暂不可用，可刷新凭据后重试"; }
}

export async function loadLogHistory() {
  const w = $("#log-worker-select").value;
  const q = $("#log-search").value.trim();
  const onlyErr = $("#log-only-err").checked ? "1" : "0";
  const qs = new URLSearchParams({ worker: w, only_errors: onlyErr, limit: "200" });
  if (q) qs.set("q", q);
  try {
    const { logs } = await api(`/api/logs/history?${qs}`);
    if ($("#log-worker-select").value !== w) return;
    $("#log-console").textContent = "";
    for (const row of logs.reverse()) appendLogLine(row);
    $("#log-status").textContent = `已加载本地归档日志 ${logs.length} 条`;
  } catch (e) { toast(e.message); }
}

export function stopTail() {
  if (es) { es.close(); es = null; }
  $("#btn-log-toggle").textContent = "开始实时 Tail";
  $("#log-status").textContent = "已断开实时流";
}

$("#log-worker-select").onchange = () => {
  if (es) stopTail();
  loadWorkerMetrics();
  loadLogHistory();
};
$("#btn-log-hist").onclick = loadLogHistory;
$("#btn-log-clear").onclick = () => { $("#log-console").textContent = ""; };
$("#btn-log-toggle").onclick = () => {
  if (es) { stopTail(); return; }
  const worker = $("#log-worker-select").value;
  if (!worker) return toast("先选择一个 Worker");
  $("#log-status").textContent = `正在连接 ${worker} 实时日志…`;
  $("#btn-log-toggle").textContent = "停止实时 Tail";
  es = new EventSource(`/api/logs/${encodeURIComponent(worker)}/stream`);
  es.addEventListener("status", (ev) => {
    const d = JSON.parse(ev.data);
    $("#log-status").textContent = `● 实时监听中 ${worker}（Tail ID: ${d.tail_id.slice(0, 8)}，自动落盘本地）`;
  });
  es.addEventListener("log", (ev) => {
    try { appendLogLine(JSON.parse(ev.data)); } catch {}
  });
  es.onerror = () => { stopTail(); };
};
