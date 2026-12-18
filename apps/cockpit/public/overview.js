import { $, api, state, fmtBytes } from "./core.js";
import { renderProjectDomain } from "./domains.js";
import { architecture, switchTab } from "./app.js";

// Keep asynchronous overview responses scoped to the project that requested them.
let overviewRevision = 0;
function setOverviewMetric(key, value, badge, foot, tone = "gray") {
  $(`#overview-${key}`).textContent = value;
  const tag = $(`#overview-${key}-badge`);
  tag.textContent = badge;
  tag.className = `badge ${tone}`;
  $(`#overview-${key}-foot`).textContent = foot;
  $(`#overview-${key}-foot`).removeAttribute("title");
}

export function updateOverviewResource(projectId, key, result) {
  const project = state.activeProject;
  if (project?.id !== projectId) return;
  if (key === "metrics") {
    setOverviewMetric("requests", Number(result.requests).toLocaleString("zh-CN"), `${(100 - Number(result.error_rate || 0)).toFixed(2)}% 成功`, `${Number(result.errors).toLocaleString("zh-CN")} 次错误 · CPU P50 ${result.cpu_p50_ms} ms`, result.errors ? "warn" : "ok");
  } else if (key === "tables") {
    const database = state.databases.find((item) => item.uuid === project.d1_id);
    const partial = result.tables.some((table) => table.row_count < 0);
    setOverviewMetric("d1", database ? fmtBytes(database.file_size) : "—", `${result.tables.length} 张表`, `${project.d1_name || "D1"} · ${partial ? "≥ " : ""}${result.tables.reduce((sum, table) => sum + Math.max(0, Number(table.row_count) || 0), 0).toLocaleString("zh-CN")} 行记录`, "ok");
  } else if (key === "studio") {
    // 若项目未绑定 Cloudflare D1（例如本地 SQLite / PG / libSQL / nicePro 应用），用多库概览填充数据库卡片
    const sources = result.data_sources || [];
    const sqlSources = sources.filter((s) => s.category === "sql");
    if (!project.d1_id) {
      $("#overview-d1").previousElementSibling.firstElementChild.textContent = "数据库引擎";
      if (sqlSources.length) {
        const primary = sqlSources.find((s) => s.active) || sqlSources[0];
        const engines = [...new Set(sqlSources.map((s) => s.engine_label))].join(" / ");
        const knownRows = (primary.tables || []).filter((t) => typeof t.row_count === "number" && t.row_count >= 0);
        const totalRows = knownRows.length ? knownRows.reduce((a, t) => a + t.row_count, 0) : null;
        const val = primary.size_bytes
          ? fmtBytes(primary.size_bytes)
          : totalRows != null
          ? `${totalRows.toLocaleString("zh-CN")} 行`
          : primary.engine_label;
        setOverviewMetric(
          "d1",
          val,
          sqlSources.length > 1 ? `多库 ${sqlSources.length} 源` : primary.engine_label,
          `${engines} · ${(primary.tables || []).length} 张表 · ${primary.status_text}`,
          primary.status === "ready" || primary.status === "online" ? "blue" : "warn"
        );
      } else if (result.declared_tables?.length) {
        setOverviewMetric("d1", `${result.declared_tables.length} 张表`, "待挂载", "已声明 Schema，可在「多库数据看板」挂载数据库", "gray");
      }
    }
    if (!project.worker_name && project.nicepro?.app_id) {
      $("#overview-requests").previousElementSibling.firstElementChild.textContent = "nicePro 应用包";
      setOverviewMetric(
        "requests",
        project.nicepro.app_id,
        (project.nicepro.active_engine || "sqlite").toUpperCase(),
        project.nicepro.base_url || "本地应用包（未配置运行地址）",
        "blue"
      );
    }
  } else if (key === "storage") {
    setOverviewMetric("r2", `${result.complete ? "" : "≥ "}${fmtBytes(result.storage_bytes)}`, result.complete ? "对象合计" : "部分列举", `${result.complete ? "" : "≥ "}${Number(result.object_count).toLocaleString("zh-CN")} 个对象 · ${project.r2_bucket}`, result.complete ? "blue" : "warn");
  } else if (key === "versions") {
    const live = [...(result.deployments?.[0]?.versions || [])].sort((a, b) => b.percentage - a.percentage)[0];
    const version = result.versions.find((item) => item.id === live?.version_id);
    setOverviewMetric("version", live?.version_id?.slice(0, 8) || "—", live ? `${live.percentage}% 流量` : "未部署", version?.annotations?.["workers/message"] || project.worker_name, live ? "ok" : "gray");
  }
}

export function renderOverview() {
  const p = state.activeProject;
  const revision = ++overviewRevision;
  $("#overview-title").textContent = p?.name || "全部账号资源";
  $("#overview-description").textContent = p?.description || "统一管理多数据库应用、Cloudflare 资源与运维说明。";
  $("#btn-overview-export").disabled = !p;
  $("#btn-overview-deploy").disabled = !p?.worker_name;
  renderProjectDomain(p);
  architecture.update(p, { databases: state.databases });

  if (!p) {
    setOverviewMetric("requests", String(state.projects.length), "项目", "已接入工作台的项目");
    setOverviewMetric("d1", state.resourceStatus.d1 === "ready" ? String(state.databases.length) : "—", "D1 数据库", state.resourceStatus.d1 === "error" ? "读取失败，可刷新凭据重试" : "账号下的数据库资源");
    setOverviewMetric("r2", state.resourceStatus.r2 === "ready" ? String(state.buckets.length) : "—", "R2 存储桶", state.resourceStatus.r2 === "error" ? "读取失败，可刷新凭据重试" : "账号下的对象存储资源");
    setOverviewMetric("version", state.resourceStatus.workers === "ready" ? String(state.workers.length) : "—", "Workers", state.resourceStatus.workers === "error" ? "读取失败，可刷新凭据重试" : "选择项目以查看线上版本");
    $("#overview-requests").previousElementSibling.firstElementChild.textContent = "已接入项目";
    $("#overview-d1").previousElementSibling.firstElementChild.textContent = "账号数据库";
    $("#overview-r2").previousElementSibling.firstElementChild.textContent = "账号存储桶";
    $("#overview-version").previousElementSibling.firstElementChild.textContent = "账号 Workers";
    return;
  }
  for (const [key, label] of Object.entries({
    requests: p.worker_name ? "24h Worker 请求" : p.nicepro ? "nicePro 应用包" : "24h Worker 请求",
    d1: p.d1_id ? "D1 数据库体积" : "数据库引擎",
    r2: "R2 存储用量",
    version: "当前线上版本",
  })) {
    $(`#overview-${key}`).previousElementSibling.firstElementChild.textContent = label;
  }
  const load = (key, url, apply) => {
    api(url).then((data) => { if (revision === overviewRevision) apply(data); }).catch((error) => {
      if (revision !== overviewRevision) return;
      setOverviewMetric(key, "—", "暂不可用", "读取失败，可刷新凭据重试", "warn");
      $(`#overview-${key}-foot`).title = error.message;
    });
  };
  setOverviewMetric("requests", "—", p.worker_name ? "读取中" : p.nicepro ? "读取中" : "未绑定", p.worker_name || p.nicepro?.app_id || "此项目未绑定 Worker");
  if (p.worker_name) load("requests", `/api/logs/${encodeURIComponent(p.worker_name)}/metrics`, (m) => {
    updateOverviewResource(p.id, "metrics", m);
  });
  const db = state.databases.find((item) => item.uuid === p.d1_id);
  setOverviewMetric("d1", db ? fmtBytes(db.file_size) : "—", p.d1_id ? "D1 数据库" : "读取中", p.d1_name || "正在识别项目数据库源…");
  if (p.d1_id) load("d1", `/api/d1/${encodeURIComponent(p.d1_id)}/tables`, ({ tables }) => {
    updateOverviewResource(p.id, "tables", { tables });
  });
  setOverviewMetric("r2", "—", p.r2_bucket ? "读取中" : "未绑定", p.r2_bucket || (p.local_files_dir ? `本地目录：${p.local_files_dir}` : "此项目未绑定 R2"));
  if (p.r2_bucket) load("r2", `/api/r2/${encodeURIComponent(p.r2_bucket)}/summary`, (u) => {
    updateOverviewResource(p.id, "storage", u);
  });
  setOverviewMetric("version", "—", p.worker_name ? "读取中" : "未绑定", p.worker_name || "此项目未绑定 Worker");
  if (p.worker_name) load("version", `/api/workers/${encodeURIComponent(p.worker_name)}/versions`, ({ deployments, versions }) => {
    updateOverviewResource(p.id, "versions", { deployments, versions });
  });
}

$("#btn-overview-export").onclick = () => $("#btn-export-proj-json").click();
$("#btn-overview-deploy").onclick = () => { switchTab("workers"); $("#deploy-msg").focus(); };
