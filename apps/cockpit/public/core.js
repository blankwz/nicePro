export const $ = (sel) => document.querySelector(sel);

export const state = {
  workers: [],
  databases: [],
  buckets: [],
  projects: [],
  activeProject: null,
  activeWorker: "",
  d1Table: "",
  d1Pk: "",
  d1Page: 1,
  d1Total: 0,
  d1Limit: 50,
  d1Row: null,
  r2Objects: [],
  r2Cursor: null,
  resourceStatus: {},
  projectDomains: new Map(),
};

// Share concurrent read requests between the overview and resource browsers.
const pendingReads = new Map();

export function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 3500);
}

export function api(url, opts = {}) {
  const isGet = (opts.method || "GET").toUpperCase() === "GET";
  if (!isGet || opts.signal) return request(url, opts);
  if (pendingReads.has(url)) return pendingReads.get(url);
  const pending = request(url, opts).finally(() => pendingReads.delete(url));
  pendingReads.set(url, pending);
  return pending;
}

async function request(url, opts = {}) {
  const isGet = (opts.method || "GET").toUpperCase() === "GET";
  const fetchOpts = !opts.signal && isGet ? { ...opts, signal: AbortSignal.timeout(25000) } : opts;
  const r = await fetch(url, fetchOpts);
  const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || data.ok === false) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

export function fmtBytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i ? 2 : 0)} ${units[i]}`;
}

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
