import { esc } from "./core.js";
const number = (value) => value == null ? "待获取" : Number(value).toLocaleString("zh-CN");
const bytes = (value) => {
  if (value == null) return "待获取";
  if (!value) return "0 B";
  const index = Math.min(3, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / 1024 ** index).toFixed(index ? 2 : 0)} ${["B", "KiB", "MiB", "GiB"][index]}`;
};
const domainSource = (source) => ({ manifest: "项目填写", "cloudflare-custom": "Cloudflare 自定义域名", "workers-dev": "workers.dev 默认地址" }[source] || "访问地址");

const ENGINE_ICON = {
  sqlite: "SQ",
  postgres: "PG",
  libsql: "LS",
  d1: "D1",
  nicepro_http: "API",
};

export function createArchitecture({ api, onNavigate, onDomains, onData }) {
  const root = document.getElementById("project-architecture");
  const $ = (selector) => root.querySelector(selector);
  let project = null;
  let revision = 0;
  let selected = "worker";
  let view = "all";
  let data = {};
  let databases = [];

  const sqlSources = () => (data.studio?.data_sources || []).filter((s) => s.category === "sql");
  const primarySqlSource = () => {
    const list = sqlSources();
    return list.find((s) => s.active) || list[0] || null;
  };
  const effectiveTables = () => {
    if (data.tables?.length) return { tables: data.tables, engine: "d1", engineLabel: "Cloudflare D1", sourceId: project?.d1_id ? `d1:${project.d1_id}` : "" };
    const src = primarySqlSource();
    if (src?.tables?.length) {
      return { tables: src.tables, engine: src.kind, engineLabel: src.engine_label, sourceId: src.id };
    }
    const declared = data.studio?.declared_tables || [];
    if (declared.length) {
      return {
        tables: declared.map((t) => ({ name: t.name, label: t.label, description: t.description, row_count: null })),
        engine: project?.nicepro?.active_engine || "sqlite",
        engineLabel: "已声明表结构",
        sourceId: "",
      };
    }
    return { tables: [], engine: "d1", engineLabel: "", sourceId: "" };
  };

  const rowCount = () => {
    const { tables } = effectiveTables();
    const known = tables.filter((t) => typeof t.row_count === "number" && t.row_count >= 0);
    if (!known.length) return null;
    return known.reduce((sum, table) => sum + table.row_count, 0);
  };
  const tableCount = () => {
    const { tables } = effectiveTables();
    return tables.length ? tables.length : null;
  };
  const db = () => databases.find((item) => item.uuid === project?.d1_id);

  function nodes() {
    const docs = project.schema_docs || {};
    const summary = docs.architecture_summary || "尚未补充架构说明，可通过 AI 导入项目清单补充。";
    const cronMentioned = /\bcron\b|定时|调度/i.test(summary);
    const allSql = sqlSources();
    const primaryDb = primarySqlSource();
    const hasCompute = Boolean(project.worker_name || project.nicepro?.base_url || project.nicepro?.app_id);
    const isNiceProOnly = !project.worker_name && Boolean(project.nicepro?.app_id);

    const dbEngineCount = allSql.length;
    const dbIcon = dbEngineCount > 1 ? `${dbEngineCount}DB` : ENGINE_ICON[primaryDb?.kind || (project.d1_id ? "d1" : "sqlite")] || "DB";
    const dbTitle =
      dbEngineCount > 1
        ? `多库引擎 (${allSql.map((s) => s.engine_label).join(" / ")})`
        : primaryDb
        ? `${primaryDb.engine_label} 数据库`
        : project.d1_id
        ? "Cloudflare D1 数据库"
        : "数据库（未绑定）";
    const dbResource =
      dbEngineCount > 1
        ? allSql.map((s) => s.target_summary).join(" · ")
        : primaryDb?.target_summary || project.d1_name || "未绑定数据库";
    const dbBound = dbEngineCount > 0 || Boolean(project.d1_id);
    const knownRows = rowCount();
    const totalTables = tableCount();

    const items = {
      entry: {
        title: "客户端与访问入口",
        icon: "↗",
        tag: "CLIENT",
        resource:
          data.domains?.primary?.hostname ||
          project.nicepro?.base_url ||
          (data.domains ? "未发现访问域名" : "正在查找访问域名…"),
        description: "通过项目访问地址或 nicePro HTTP 接口进入前端与 API。云端地址自动发现自定义域名与 workers.dev。",
        metrics: [
          ["已发现地址", data.domains ? `${data.domains.domains.length} 个` : project.nicepro?.base_url ? "1 个 (本地)" : "待获取"],
          ["地址来源", data.domains?.primary ? domainSource(data.domains.primary.source) : project.nicepro?.base_url ? "nicePro 本地部署" : "未确认"],
        ],
        foot: data.domains?.warnings?.join("；") || "自动发现只读取云端与本地配置，不修改项目清单。",
        action: null,
      },
      cron: {
        title: cronMentioned ? "定时触发 / 调度" : "触发入口（待说明）",
        icon: "◷",
        tag: "TRIGGER",
        resource: cronMentioned ? summary.match(/每\s*\d*\s*分钟/)?.[0] || "项目说明中提及定时任务" : "未提供触发配置",
        description: cronMentioned ? summary : "项目清单未说明 Cron 或其他触发器。此节点仅标记触发入口，不表示已启用定时任务。",
        metrics: [["信息来源", "项目说明"], ["运行状态", "未验证"]],
        foot: "此处不根据项目名称猜测 Cron 频率或外部服务。",
        action: project.worker_name ? ["logs", "查看日志与运行指标"] : null,
      },
      worker: isNiceProOnly
        ? {
            title: "nicePro 应用内核",
            icon: "NP",
            tag: "RUNTIME",
            resource: project.nicepro?.base_url || `applications/${project.nicepro?.app_id}`,
            unbound: false,
            value: (project.nicepro?.active_engine || "sqlite").toUpperCase(),
            unit: project.nicepro?.base_url ? "已配置服务地址" : "应用包模式",
            description: summary,
            metrics: [
              ["应用包 ID", project.nicepro?.app_id || "—"],
              ["当前引擎", (project.nicepro?.active_engine || "sqlite").toUpperCase()],
              ["已接入数据源", `${(data.studio?.data_sources || []).length} 个`],
              ["运行入口", project.nicepro?.base_url || "未启动本地服务"],
            ],
            foot: "nicePro 同一应用包可零改造运行在 SQLite / PostgreSQL / libSQL / Cloudflare D1。",
            action: ["studio", "打开多库数据看板"],
          }
        : {
            title: "Cloudflare Worker",
            icon: "W",
            tag: "COMPUTE",
            resource: project.worker_name || "未绑定 Worker",
            unbound: !hasCompute,
            value: project.worker_name ? number(data.metrics?.requests) : "未绑定",
            unit: "请求 / 24h",
            description: summary,
            metrics: [
              ["24h 请求", number(data.metrics?.requests)],
              ["CPU P50", data.metrics ? `${data.metrics.cpu_p50_ms} ms` : "待获取"],
              ["24h 错误", number(data.metrics?.errors)],
              ["当前版本", data.version?.version_id?.slice(0, 8) || "待获取"],
            ],
            foot: data.errors?.metrics || "指标来自 Cloudflare Analytics；结构描述来自项目清单。",
            action: project.worker_name ? ["workers", "管理版本与发布"] : null,
          },
      d1: {
        title: dbTitle,
        icon: dbIcon,
        tag: dbEngineCount > 1 ? "MULTI-DB" : "DATABASE",
        resource: dbResource,
        unbound: !dbBound,
        value: dbBound ? (knownRows != null ? number(knownRows) : totalTables != null ? `${totalTables} 张表` : "就绪") : "未绑定",
        unit: knownRows != null ? `行 · ${totalTables ?? 0} 张表` : primaryDb?.status_text || "数据库",
        description: dbEngineCount > 1
          ? `当前项目同时挂载了 ${dbEngineCount} 个 SQL 数据库引擎（${allSql.map((s) => s.label).join("、")}），可在多库数据看板一键切换浏览与横向行数对拍。`
          : "保存项目结构化记录。下方按表行数展示数据分布，点击任意表可直达多库数据看板。",
        metrics: [
          ["数据引擎数", `${dbEngineCount || (project.d1_id ? 1 : 0)} 个 SQL 源`],
          ["数据表", totalTables == null ? "待获取" : `${totalTables} 张`],
          ["记录总数", knownRows == null ? "待探查" : `${number(knownRows)} 行`],
          ["体积 / 状态", db()?.file_size ? bytes(db().file_size) : primaryDb?.size_bytes ? bytes(primaryDb.size_bytes) : primaryDb?.status_text || "待获取"],
        ],
        foot: data.errors?.tables || "多库引擎分别独立声明能力与连接状态，绝不静默降级。",
        action: dbBound ? ["studio", "打开多库数据看板"] : null,
      },
      r2: {
        title: "R2 对象存储",
        icon: "R2",
        tag: "STORAGE",
        resource: project.r2_bucket || (project.local_files_dir ? "本地文件目录" : "未绑定对象存储"),
        unbound: !project.r2_bucket,
        value: project.r2_bucket ? `${data.storage?.complete === false ? "≥ " : ""}${number(data.storage?.object_count)}` : "未绑定",
        unit: project.r2_bucket ? "个对象 · 全桶" : "对象存储",
        description: project.r2_bucket
          ? "保存附件、快照等文件。容量由当前存储桶的对象清单逐页汇总。"
          : project.local_files_dir
          ? `当前未绑定云端 R2，本地附件目录为：${project.local_files_dir}`
          : "此项目未绑定 R2。图中虚线节点表示未绑定资源。",
        metrics: [
          ["对象数量", number(data.storage?.object_count)],
          ["对象合计", bytes(data.storage?.storage_bytes)],
          ["有数据目录", data.storage ? `${data.storage.prefixes.length} 个` : "待获取"],
          ["列举状态", data.storage ? (data.storage.complete ? "已完整列举" : "部分列举") : "待获取"],
        ],
        foot: data.errors?.storage || "每次最多列举 20 页；容量不等同于账单用量。",
        action: project.r2_bucket ? ["r2", "打开文件浏览器"] : null,
      },
    };
    if (!project.r2_bucket && /AI\s*供应商|模型.*请求|请求.*模型/i.test(`${summary} ${project.description || ""}`)) {
      delete items.r2;
      items.external = {
        title: "AI 供应商",
        icon: "AI",
        tag: "EXTERNAL",
        resource: "项目配置的模型服务",
        description: "项目说明提及调用 AI 供应商。Worker 发起模型请求，执行记录写入数据库；这里不展示供应商密钥。",
        metrics: [["信息来源", "项目说明"], ["调用入口", project.worker_name || "未绑定"]],
        foot: "未从配置中读取或展示密钥，也不推测具体供应商地址。",
        action: project.worker_name ? ["logs", "查看运行日志"] : null,
      };
    }
    return items;
  }

  function renderNodes() {
    if (!project) return;
    const items = nodes();
    $("#arch-topology").innerHTML = `<svg class="arch-wires" aria-hidden="true"></svg>${Object.entries(items)
      .map(
        ([key, node]) =>
          `<button class="arch-node${node.unbound ? " arch-node-unbound" : ""}${view === "data" && ["entry", "cron"].includes(key) ? " dim" : ""}" data-arch-node="${key}" aria-pressed="${key === selected}" aria-label="查看${esc(node.title)}详情"><span class="arch-node-top"><span class="arch-node-icon">${node.icon}</span><span class="arch-node-tag">${node.tag}</span></span><span class="arch-node-name">${esc(node.title)}</span><span class="arch-node-resource">${esc(node.resource)}</span>${node.value !== undefined ? `<span class="arch-node-count">${esc(node.value)}<small>${esc(node.unit)}</small></span>` : ""}</button>`
      )
      .join("")}`;
    root.querySelectorAll("[data-arch-node]").forEach((button) => {
      button.onclick = () => {
        selected = button.dataset.archNode;
        renderSelection();
      };
    });
    const allSql = sqlSources();
    const dbText = allSql.length ? allSql.map((s) => s.engine_label).join(" + ") : project.d1_id ? "D1" : "";
    const computeName = project.worker_name || (project.nicepro?.app_id ? `nicePro (${project.nicepro.app_id})` : "");
    $("#arch-map-description").textContent = computeName
      ? `访问入口 → ${computeName}${dbText ? ` → ${dbText}` : ""}${project.r2_bucket ? " / R2 文件" : ""}`
      : "此项目尚未绑定计算节点，可编辑项目或挂载数据库源。";
    $("#arch-version-note").textContent = data.version
      ? `${data.version.version_id.slice(0, 8)} · ${data.version.percentage}% 流量`
      : project.nicepro?.app_id
      ? `nicePro 应用包 · ${project.nicepro.app_id}`
      : "";
    renderSelection();
  }

  function renderSelection() {
    if (!project) return;
    const items = nodes();
    if (!items[selected]) selected = "worker";
    const node = items[selected];
    root.querySelectorAll("[data-arch-node]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.archNode === selected)));
    $("#arch-inspector").innerHTML = `<div class="arch-detail-label">RESOURCE INSPECTOR</div><div class="arch-detail-icon">${node.icon}</div><h3 class="arch-detail-title">${esc(node.title)}</h3><code class="arch-detail-resource">${esc(node.resource)}</code><dl class="arch-detail-metrics">${node.metrics.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl><p class="arch-detail-description">${esc(node.description)}</p>${selected === "entry" ? `<div class="arch-domain-list">${(data.domains?.domains || []).map((domain) => `<div><a href="${esc(domain.url)}" target="_blank" rel="noopener noreferrer">${esc(domain.hostname)} ↗</a><br><span>${domainSource(domain.source)}</span></div>`).join("")}</div>` : ""}<p class="arch-detail-foot">${esc(node.foot)}</p>${node.action ? `<button class="btn sm" data-arch-action="${node.action[0]}">${node.action[1]} →</button>` : ""}`;
    const action = $("[data-arch-action]");
    if (action) action.onclick = () => onNavigate(action.dataset.archAction);
    requestAnimationFrame(drawWires);
  }

  function drawWires() {
    if (root.hidden || !project) return;
    const canvas = $("#arch-topology");
    const svg = $(".arch-wires");
    if (!svg) return;
    const bounds = canvas.getBoundingClientRect();
    const hasCompute = Boolean(project.worker_name || project.nicepro?.app_id);
    const hasDb = Boolean(project.d1_id || sqlSources().length);
    const edges = hasCompute
      ? [
          ["entry", "worker", "访问", false],
          ["cron", "worker", "触发", true],
          ...(hasDb ? [["worker", "d1", "SQL", false]] : []),
          ...(project.r2_bucket ? [["worker", "r2", "对象读写", false]] : nodes().external ? [["worker", "external", "HTTPS", false]] : []),
        ]
      : [];
    svg.setAttribute("viewBox", `0 0 ${bounds.width} ${bounds.height}`);
    const mobile = matchMedia("(max-width: 760px)").matches;
    svg.innerHTML = edges
      .map(([from, to, label, secondary]) => {
        const aEl = $(`[data-arch-node="${from}"]`);
        const bEl = $(`[data-arch-node="${to}"]`);
        if (!aEl || !bEl) return "";
        const a = aEl.getBoundingClientRect();
        const b = bEl.getBoundingClientRect();
        const x1 = (mobile ? a.left + a.width / 2 : a.right) - bounds.left;
        const y1 = (mobile ? a.bottom : a.top + a.height / 2) - bounds.top;
        const x2 = (mobile ? b.left + b.width / 2 : b.left) - bounds.left;
        const y2 = (mobile ? b.top : b.top + b.height / 2) - bounds.top;
        const path = mobile
          ? `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`
          : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
        const muted = view === "data" && [from, to].some((key) => ["entry", "cron"].includes(key));
        return `<path class="arch-wire${selected === from || selected === to ? " active" : ""}${secondary ? " secondary" : ""}${muted ? " muted" : ""}" d="${path}"/><text class="arch-wire-label" x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 7}" text-anchor="middle">${label}</text>`;
      })
      .join("");
  }

  function renderDistribution() {
    const message = (text, error) => `<p class="arch-message${error ? " error" : ""}">${esc(text)}</p>`;
    const { tables: rawTables, engine, engineLabel, sourceId } = effectiveTables();
    const engBadge = $("#arch-table-engine");
    if (engBadge) {
      if (engineLabel) {
        engBadge.hidden = false;
        engBadge.textContent = engineLabel;
        engBadge.dataset.engine = engine;
      } else {
        engBadge.hidden = true;
      }
    }

    const totalR = rowCount();
    $("#arch-table-total").textContent = rawTables.length
      ? `${rawTables.length} 张表${totalR != null ? ` · ${number(totalR)} 行` : ""}`
      : "";
    const tables = [...rawTables]
      .sort((a, b) => (b.row_count ?? -1) - (a.row_count ?? -1))
      .slice(0, 6);
    const maxRows = Math.max(1, ...tables.map((table) => (typeof table.row_count === "number" && table.row_count > 0 ? table.row_count : 0)));

    $("#arch-table-bars").innerHTML = !rawTables.length
      ? message(data.errors?.tables || "当前项目未绑定数据库表，可在「多库数据看板」挂载 SQLite / PG / libSQL / D1。", !!data.errors?.tables)
      : tables
          .map((table) => {
            const hasCount = typeof table.row_count === "number" && table.row_count >= 0;
            const width = hasCount ? (table.row_count / maxRows) * 100 : 0;
            const docLabel = project.schema_docs?.tables?.[table.name]?.label || table.label || "数据表";
            return `<button class="arch-data-row" data-arch-table="${esc(table.name)}" title="${esc(project.schema_docs?.tables?.[table.name]?.description || table.name)}"><span class="arch-data-name">${esc(table.name)}<small>${esc(docLabel)}</small></span><span class="arch-bar-track"><span class="arch-bar-fill" data-engine="${esc(engine)}" style="width:${width}%"></span></span><span class="arch-data-value">${hasCount ? `${number(table.row_count)} 行` : "待探查"}</span></button>`;
          })
          .join("");
    root.querySelectorAll("[data-arch-table]").forEach((button) => {
      button.onclick = () => {
        if (sourceId) {
          onNavigate("studio", { sourceId, table: button.dataset.archTable });
        } else if (project.d1_id) {
          onNavigate("d1", { table: button.dataset.archTable });
        } else {
          onNavigate("studio", { table: button.dataset.archTable });
        }
      };
    });

    $("#arch-r2-total").textContent = data.storage ? `${data.storage.complete ? "" : "≥ "}${number(data.storage.object_count)} 个对象` : "";
    const maxBytes = Math.max(1, ...(data.storage?.prefixes || []).map((prefix) => prefix.bytes));
    $("#arch-prefixes").innerHTML = !project.r2_bucket
      ? message(project.local_files_dir ? `此项目使用本地附件目录（${project.local_files_dir}），未绑定云端 R2。` : "此项目未绑定 R2，对象存储不属于当前架构。")
      : !data.storage
      ? message(data.errors?.storage || "正在分页汇总全桶对象…", !!data.errors?.storage)
      : !data.storage.prefixes.length
      ? message("当前存储桶没有对象。")
      : data.storage.prefixes
          .map(
            (prefix) =>
              `<button class="arch-prefix" data-arch-prefix="${esc(prefix.prefix)}"><div class="arch-prefix-head"><code>${esc(prefix.prefix || "根目录")}</code><span>${number(prefix.count)} 个 · ${bytes(prefix.bytes)}</span></div><div class="arch-bar-track"><span class="arch-bar-fill" style="width:${(prefix.bytes / maxBytes) * 100}%"></span></div><p>${esc(project.schema_docs?.r2_prefixes?.[prefix.prefix] || "未补充此目录的业务说明")}</p></button>`
          )
          .join("");
    root.querySelectorAll("[data-arch-prefix]").forEach((button) => {
      button.onclick = () => onNavigate("r2", { prefix: button.dataset.archPrefix });
    });
  }

  async function update(nextProject, options = {}) {
    const current = ++revision;
    databases = options.databases || databases;
    if (!nextProject) {
      project = null;
      data = {};
      root.hidden = true;
      return;
    }
    const changed = !project || ["id", "worker_name", "d1_id", "r2_bucket", "local_sqlite_path"].some((key) => project[key] !== nextProject[key]);
    project = nextProject;
    if (changed) {
      selected = "worker";
      view = "all";
      data = {};
    }
    data.errors = {};
    root.hidden = false;
    $("#arch-updated").textContent = "正在读取架构与多库状态…";
    $("#btn-refresh-architecture").disabled = true;
    root.querySelectorAll("[data-arch-view]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.archView === view)));
    renderNodes();
    renderDistribution();
    const p = project;
    const jobs = [
      ["studio", `/api/projects/${encodeURIComponent(p.id)}/studio/overview`],
      ["metrics", p.worker_name && `/api/logs/${encodeURIComponent(p.worker_name)}/metrics`],
      ["tables", p.d1_id && `/api/d1/${encodeURIComponent(p.d1_id)}/tables`],
      ["versions", p.worker_name && `/api/workers/${encodeURIComponent(p.worker_name)}/versions`],
      ["storage", p.r2_bucket && `/api/r2/${encodeURIComponent(p.r2_bucket)}/summary${options.refresh ? "?refresh=1" : ""}`],
      ["domains", `/api/projects/${encodeURIComponent(p.id)}/domains${options.refresh ? "?refresh=1" : ""}`],
    ];
    await Promise.all(
      jobs.map(async ([key, url]) => {
        if (!url) {
          delete data[key];
          return;
        }
        try {
          const result = await api(url);
          if (current !== revision) return;
          if (key === "versions") data.version = [...(result.deployments?.[0]?.versions || [])].sort((a, b) => b.percentage - a.percentage)[0];
          else data[key] = key === "tables" ? result.tables : result;
          if (key === "domains") onDomains?.(p.id, result);
          onData?.(p.id, key, result);
        } catch (error) {
          if (current !== revision) return;
          delete data[key];
          if (key === "versions") delete data.version;
          if (key !== "domains") data.errors[key] = `读取失败：${error.message}。可点击「刷新架构数据」重试。`;
        }
        if (current !== revision) return;
        renderNodes();
        renderDistribution();
      })
    );
    if (current !== revision) return;
    $("#btn-refresh-architecture").disabled = false;
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    $("#arch-updated").textContent = `${Object.keys(data.errors).length ? "部分数据不可用" : "已更新"} · ${time}`;
  }

  root.querySelectorAll("[data-arch-view]").forEach((button) => {
    button.onclick = () => {
      view = button.dataset.archView;
      root.querySelectorAll("[data-arch-view]").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
      root.querySelectorAll("[data-arch-node]").forEach((node) => node.classList.toggle("dim", view === "data" && ["entry", "cron"].includes(node.dataset.archNode)));
      drawWires();
    };
  });
  $("#btn-refresh-architecture").onclick = () => {
    if (project) update(project, { refresh: true });
  };
  new ResizeObserver(() => requestAnimationFrame(drawWires)).observe($("#arch-topology"));
  return { update, redraw: () => requestAnimationFrame(drawWires) };
}
