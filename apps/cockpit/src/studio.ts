import type { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { cfGraphQL } from "./cf.js";
import {
  type DataViewConfig,
  type NiceProBinding,
  type ProjectProfile,
  type ProjectSchemaDocs,
  type StudioSourceKind,
  type TableDoc,
  PROJECT_ROOT,
  getProjectById,
  loadProjects,
  saveProjects,
} from "./store.js";
import {
  browseTableOnSource,
  compareProjectSources,
  executeReadOnlySqlOnSource,
  explainReadOnlySqlOnSource,
  inspectDataSource,
  invalidateStudioCaches,
  isReadOnlySql,
  listSqliteTablesDetailed,
  queryD1ViaCloudflare,
  queryLocalSqlite,
  readConsoleStateFile,
  redactRow,
  resolveProjectDataSources,
  stripInternalSource,
  stripSourceSuffix,
  validateManualDbSourceInput,
  type StudioDataSource,
} from "./studio-engines.js";
import {
  executeCrossDbMigration,
  planCrossDbMigration,
  type MigrationMode,
} from "./studio-migrate.js";
import {
  deleteRowOnSource,
  insertRowOnSource,
  updateRowOnSource,
} from "./studio-mutate.js";

export { isReadOnlySql };

export function extractNiceProRows(payload: unknown, envelope?: string): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
  }
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const candidates = [
    ...(envelope ? [envelope] : []),
    "items",
    "prompts",
    "products",
    "warehouses",
    "tasks",
    "inbox",
    "rows",
    "data",
    "records",
  ];
  for (const key of candidates) {
    const val = obj[key];
    if (Array.isArray(val)) {
      return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    }
  }
  for (const val of Object.values(obj)) {
    if (Array.isArray(val) && (!val.length || typeof val[0] === "object")) {
      return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    }
  }
  return [];
}

async function queryNiceProHttp(
  baseUrl: string,
  endpoint: string,
  envelope?: string
): Promise<{ rows: Array<Record<string, unknown>>; duration_ms: number }> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleanBase)) {
    throw new Error(`nicePro 服务地址不合法：${baseUrl}`);
  }
  const cleanPath = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const url = `${cleanBase}${cleanPath}`;
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = process.env.NICEPRO_ADMIN_TOKEN?.trim() || process.env.NICEPRO_API_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const t0 = Date.now();
  const resp = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const errMsg =
      (data && typeof data === "object" && "error" in data && String((data as Record<string, unknown>).error)) ||
      `HTTP ${resp.status}`;
    throw new Error(`nicePro API 请求失败 (${cleanPath})：${errMsg}`);
  }
  const rows = extractNiceProRows(data, envelope).map(redactRow);
  return { rows, duration_ms: Date.now() - t0 };
}

/* ==================== NICEPRO WORKSPACE DISCOVERY ==================== */

interface DiscoveredNiceProApp {
  dirName: string;
  appId: string;
  appDir: string;
  tables: string[];
  listRoutes: Array<{ path: string; operation: string; envelope?: string; entity?: string }>;
  deployConfigPath?: string;
  baseUrl?: string;
  stateFile?: string;
  localFilesDir?: string;
  localSqlitePath?: string;
  activeEngine?: string;
}

const KNOWN_APP_META: Record<string, { name: string; desc: string; tableLabels: Record<string, string> }> = {
  "prompts-vault": {
    name: "Prompts Vault (nicePro)",
    desc: "nicePro 提示词库与渲染历史 · 四库通用应用包",
    tableLabels: { prompts: "提示词模板库", prompt_runs: "渲染执行历史" },
  },
  inventory: {
    name: "Inventory 库存台账 (nicePro)",
    desc: "nicePro 商品、仓库与库存流水 · 四库通用应用包",
    tableLabels: {
      products: "商品主档",
      warehouses: "仓库清单",
      stock: "实时库存",
      stock_adjustments: "库存调整流水",
    },
  },
  hamsternest: {
    name: "仓鼠窝 (Hamster Nest)",
    desc: "个人收藏库 · nicePro + Cloudflare Workers + D1 + R2",
    tableLabels: {
      items: "正式馆藏库",
      inbox: "收件箱",
      tasks: "待办看板",
      annotations: "阅读批注",
      clipboard: "剪贴板暂存",
      kv_settings: "键值配置",
      item_snapshots: "离线快照",
      api_tokens: "接入令牌",
    },
  },
};

function readIfExists(filePath: string): string {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : "";
  } catch {
    return "";
  }
}

export function discoverNiceProWorkspace(repoDir: string): DiscoveredNiceProApp[] {
  const appsRoot = path.join(repoDir, "applications");
  if (!fs.existsSync(appsRoot)) {
    throw new Error(`未找到 nicePro applications 目录：${appsRoot}`);
  }

  // 1. 扫描 deploy/*/nicepro.deploy.json
  const deployByApp = new Map<
    string,
    { configPath: string; baseUrl?: string; stateFile?: string; filesDir?: string }
  >();
  const deployRoot = path.join(repoDir, "deploy");
  if (fs.existsSync(deployRoot)) {
    for (const ent of fs.readdirSync(deployRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const cfgPath = path.join(deployRoot, ent.name, "nicepro.deploy.json");
      if (!fs.existsSync(cfgPath)) continue;
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
          app?: string;
          stateFile?: string;
          listen?: { host?: string; port?: number };
          files?: { rootDir?: string };
        };
        const baseDir = path.dirname(cfgPath);
        const host = cfg.listen?.host || "127.0.0.1";
        const port = cfg.listen?.port;
        const entry = {
          configPath: cfgPath,
          baseUrl: port ? `http://${host}:${port}` : undefined,
          stateFile: cfg.stateFile ? path.resolve(baseDir, cfg.stateFile) : undefined,
          filesDir: cfg.files?.rootDir ? path.resolve(baseDir, cfg.files.rootDir) : undefined,
        };
        if (cfg.app) deployByApp.set(cfg.app, entry);
        deployByApp.set(ent.name, entry);
      } catch {
        // 忽略损坏的部署模板
      }
    }
  }

  // 2. 扫描 applications/<app>
  const discovered: DiscoveredNiceProApp[] = [];
  for (const ent of fs.readdirSync(appsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const appDir = path.join(appsRoot, ent.name);
    const indexSrc = readIfExists(path.join(appDir, "src", "index.ts"));
    const schemaSrc = readIfExists(path.join(appDir, "src", "schema.ts"));
    const combined = `${indexSrc}\n${schemaSrc}`;
    if (!combined.trim()) continue;

    const appIdMatch = combined.match(/appId\s*:\s*["']([^"']+)["']/);
    const appId = appIdMatch?.[1] || ent.name;

    // 提取建表名
    const tableSet = new Set<string>();
    for (const m of combined.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z_][a-zA-Z0-9_]*)/gi)) {
      tableSet.add(m[1]);
    }

    // 提取 generic.list 操作映射
    const opMeta = new Map<string, { entity?: string; envelope?: string }>();
    for (const m of combined.matchAll(
      /["']([^"']+)["']\s*:\s*\{[^}]*template\s*:\s*["']generic\.list["'][^}]*\}/g
    )) {
      const opId = m[1];
      const block = m[0];
      const entity = block.match(/entity\s*:\s*["']([^"']+)["']/)?.[1];
      const envelope = block.match(/listEnvelope\s*:\s*["']([^"']+)["']/)?.[1];
      opMeta.set(opId, { entity, envelope });
    }

    // 提取 GET 列表路由（排除带 :id 参数的路径）
    const listRoutes: DiscoveredNiceProApp["listRoutes"] = [];
    for (const m of combined.matchAll(
      /\{\s*method\s*:\s*["']GET["']\s*,\s*path\s*:\s*["']([^"']+)["']\s*,\s*operation\s*:\s*["']([^"']+)["']/g
    )) {
      const routePath = m[1];
      const opId = m[2];
      if (routePath.includes(":")) continue;
      if (opMeta.has(opId)) {
        const meta = opMeta.get(opId)!;
        listRoutes.push({ path: routePath, operation: opId, envelope: meta.envelope, entity: meta.entity });
      }
    }

    const dep = deployByApp.get(appId) || deployByApp.get(ent.name);
    let localSqlitePath: string | undefined;
    let activeEngine: string | undefined;
    const st = readConsoleStateFile(dep?.stateFile);
    if (st?.profiles.length && dep?.stateFile) {
      const active =
        st.profiles.find((p) => p.id === st.activeProfileId) || st.profiles[0];
      if (active) {
        activeEngine = active.provider || active.engine || active.kind;
      }
      // 查找任意一个指向真实本地文件的 sqlite 档案
      for (const prof of [active, ...st.profiles]) {
        if (!prof) continue;
        const prov = (prof.provider || prof.engine || prof.kind || "").toLowerCase();
        if (prov !== "sqlite") continue;
        const fn =
          (typeof prof.connection?.filePath === "string" && prof.connection.filePath) ||
          (typeof prof.connection?.file === "string" && prof.connection.file) ||
          prof.filename ||
          prof.path;
        if (fn && typeof fn === "string") {
          const resolved = path.resolve(path.dirname(dep.stateFile), fn);
          if (fs.existsSync(resolved)) {
            localSqlitePath = resolved;
            break;
          }
        }
      }
    }

    discovered.push({
      dirName: ent.name,
      appId,
      appDir,
      tables: [...tableSet],
      listRoutes,
      deployConfigPath: dep?.configPath,
      baseUrl: dep?.baseUrl,
      stateFile: dep?.stateFile,
      localFilesDir: dep?.filesDir,
      localSqlitePath,
      activeEngine,
    });
  }
  return discovered;
}

function buildNiceProViews(app: DiscoveredNiceProApp, existingD1Id?: string): DataViewConfig[] {
  const known = KNOWN_APP_META[app.appId] || KNOWN_APP_META[app.dirName];
  const views: DataViewConfig[] = [];

  // 1. 若配置了 nicePro HTTP 实例地址，为每个 generic.list 路由生成视图（标题干净无冗余后缀）
  if (app.baseUrl && app.listRoutes.length) {
    for (const r of app.listRoutes.slice(0, 5)) {
      const entity = r.entity || r.envelope || r.operation;
      const label = known?.tableLabels?.[entity] || entity;
      views.push({
        id: `np-http-${entity}`,
        title: label,
        description: `通过 nicePro HTTP 接口 ${r.path} 读取（通吃当前激活引擎）`,
        source: "nicepro_http",
        table: entity,
        layout: entity === "prompts" || entity === "items" ? "cards" : "table",
        endpoint: r.path,
        envelope: r.envelope,
      });
    }
  }

  // 2. 若探测到本地 SQLite 文件，生成对应视图
  if (app.localSqlitePath && fs.existsSync(app.localSqlitePath)) {
    for (const tbl of app.tables.slice(0, 4)) {
      const safe = tbl.replace(/"/g, '""');
      const label = known?.tableLabels?.[tbl] || tbl;
      views.push({
        id: `np-sqlite-${tbl}`,
        title: label,
        description: `直连本地 SQLite 表 ${tbl}`,
        source: "sqlite",
        table: tbl,
        layout: "table",
        sql: `SELECT * FROM "${safe}" LIMIT 80;`,
        kpis: [{ label: `${label}总数`, sql: `SELECT COUNT(*) AS v FROM "${safe}";`, tone: "accent" }],
      });
    }
  }

  // 3. 若已绑定 Cloudflare D1，补充 D1 视图（不带冗余后缀）
  if (existingD1Id && app.tables.length) {
    for (const tbl of app.tables.slice(0, 3)) {
      const safe = tbl.replace(/"/g, '""');
      const label = known?.tableLabels?.[tbl] || tbl;
      views.push({
        id: `np-d1-${tbl}`,
        title: label,
        description: `查询线上 Cloudflare D1 表 ${tbl}`,
        source: "d1",
        table: tbl,
        layout: tbl === "items" || tbl === "prompts" ? "cards" : "table",
        sql: `SELECT * FROM "${safe}" LIMIT 60;`,
        kpis: [{ label: `${label}总数`, sql: `SELECT COUNT(*) AS v FROM "${safe}";`, tone: "accent" }],
      });
    }
  }

  return views;
}

function getEffectiveViews(project: ProjectProfile, preResolved?: StudioDataSource[]): DataViewConfig[] {
  const sources = preResolved || resolveProjectDataSources(project);
  const grouped = sources.flatMap((s) => s.views);
  if (grouped.length) return grouped;

  const autoViews: DataViewConfig[] = [];
  if (project.local_sqlite_path && fs.existsSync(project.local_sqlite_path)) {
    const tables = listSqliteTablesDetailed(project.local_sqlite_path, project.schema_docs).slice(0, 5);
    for (const t of tables) {
      const safe = t.name.replace(/"/g, '""');
      autoViews.push({
        id: `auto-sqlite-${t.name}`,
        title: t.label,
        description: t.description || `本地 SQLite 表 ${t.name}（${t.row_count} 行）`,
        source: "sqlite",
        table: t.name,
        layout: "table",
        sql: `SELECT * FROM "${safe}" LIMIT 80;`,
      });
    }
  } else if (project.d1_id && project.schema_docs?.tables) {
    for (const [name, doc] of Object.entries(project.schema_docs.tables).slice(0, 4)) {
      const safe = name.replace(/"/g, '""');
      autoViews.push({
        id: `auto-d1-${name}`,
        title: doc.label || name,
        description: doc.description,
        source: "d1",
        table: name,
        layout: "table",
        sql: `SELECT * FROM "${safe}" LIMIT 60;`,
        json_fields: doc.json_columns,
      });
    }
  }
  return autoViews;
}

async function probeNiceProHealth(baseUrl: string): Promise<{
  online: boolean;
  ready: boolean;
  latency_ms: number;
  health?: unknown;
  ready_detail?: unknown;
  error?: string;
}> {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(clean)) {
    return { online: false, ready: false, latency_ms: 0, error: "未配置合法的 nicePro HTTP 地址" };
  }
  const t0 = Date.now();
  try {
    const [hResp, rResp] = await Promise.all([
      fetch(`${clean}/health`, { signal: AbortSignal.timeout(2500) }),
      fetch(`${clean}/ready`, { signal: AbortSignal.timeout(2500) }).catch(() => null),
    ]);
    const health = await hResp.json().catch(() => null);
    const readyDetail = rResp ? await rResp.json().catch(() => null) : null;
    return {
      online: hResp.ok,
      ready: Boolean(rResp?.ok),
      latency_ms: Date.now() - t0,
      health,
      ready_detail: readyDetail,
    };
  } catch (err) {
    return {
      online: false,
      ready: false,
      latency_ms: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function registerStudioRoutes(app: Hono): void {
  /* ---- 返回默认 nicePro 工作区路径、识别规则与可发现应用预览 ---- */
  app.get("/api/projects/nicepro-workspace-info", (c) => {
    const defaultRepoDir = path.resolve(PROJECT_ROOT, "..", "..");
    const requested = (c.req.query("repo_dir") || "").trim();
    const repoDir = path.resolve(requested || defaultRepoDir);
    const appsDir = path.join(repoDir, "applications");
    const deployDir = path.join(repoDir, "deploy");
    const exists = fs.existsSync(appsDir);
    let detectedApps: Array<{
      app_id: string;
      dir_name: string;
      tables: number;
      routes: number;
      has_deploy_config: boolean;
      has_local_sqlite: boolean;
      active_engine: string | null;
    }> = [];
    if (exists) {
      try {
        detectedApps = discoverNiceProWorkspace(repoDir).map((a) => ({
          app_id: a.appId,
          dir_name: a.dirName,
          tables: a.tables.length,
          routes: a.listRoutes.length,
          has_deploy_config: Boolean(a.deployConfigPath),
          has_local_sqlite: Boolean(a.localSqlitePath),
          active_engine: a.activeEngine || null,
        }));
      } catch {
        detectedApps = [];
      }
    }
    return c.json({
      ok: true,
      default_repo_dir: defaultRepoDir,
      repo_dir: repoDir,
      apps_dir: appsDir,
      deploy_dir: deployDir,
      exists,
      detected_apps: detectedApps,
    });
  });

  /* ---- 一键自动发现并接入 nicePro 工作区下全部应用包 ---- */
  app.post("/api/projects/connect-nicepro", async (c) => {
    const body = await c.req
      .json<{ repo_dir?: string; base_url?: string }>()
      .catch((): { repo_dir?: string; base_url?: string } => ({}));
    const defaultRepoDir = path.resolve(PROJECT_ROOT, "..", "..");
    const repoDir = path.resolve(body.repo_dir?.trim() || defaultRepoDir);
    const apps = discoverNiceProWorkspace(repoDir);
    if (!apps.length) {
      return c.json({ ok: false, error: `在 ${repoDir}\\applications 下未发现有效 nicePro 应用包` }, 404);
    }

    const list = loadProjects();
    const touched: ProjectProfile[] = [];

    for (const item of apps) {
      const matchIdx = list.findIndex(
        (p) =>
          p.id === item.appId ||
          p.id === `nicepro-${item.dirName}` ||
          (item.dirName === "hamsternest" && p.id === "hamster-nest")
      );
      const existing = matchIdx >= 0 ? list[matchIdx] : undefined;
      const known = KNOWN_APP_META[item.appId] || KNOWN_APP_META[item.dirName];
      const baseUrl = body.base_url?.trim() || item.baseUrl || existing?.nicepro?.base_url || "";
      const niceproBinding: NiceProBinding = {
        repo_dir: repoDir,
        app_id: item.appId,
        app_dir: item.appDir,
        deploy_config: item.deployConfigPath || existing?.nicepro?.deploy_config,
        base_url: baseUrl || undefined,
        console_url: baseUrl ? `${baseUrl.replace(/\/+$/, "")}/console` : existing?.nicepro?.console_url,
        state_file: item.stateFile || existing?.nicepro?.state_file,
        active_engine: item.activeEngine || (existing?.d1_id ? "d1" : existing?.nicepro?.active_engine || "sqlite"),
      };

      const tablesDoc: Record<string, TableDoc> = { ...(existing?.schema_docs?.tables || {}) };
      for (const tbl of item.tables) {
        if (!tablesDoc[tbl]) {
          tablesDoc[tbl] = {
            label: known?.tableLabels?.[tbl] || tbl,
            description: `nicePro 应用包 ${item.appId} 声明的数据表`,
          };
        }
      }

      const generatedViews = buildNiceProViews(
        { ...item, baseUrl: baseUrl || undefined },
        existing?.d1_id
      );

      // 合并视图：保留已有精选视图并避免对同一数据源的同一表重复生成自动视图
      const existingViews = (existing?.schema_docs?.views || []).map((v) => ({
        ...v,
        title: stripSourceSuffix(v.title) || v.title,
      }));
      const coveredKeys = new Set<string>();
      for (const ev of existingViews) {
        const tbl = ev.table || ev.sql?.match(/\bFROM\s+["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?/i)?.[1];
        if (tbl) coveredKeys.add(`${ev.source}:${tbl.toLowerCase()}`);
      }
      const mergedViews = existingViews.length
        ? [
            ...existingViews,
            ...generatedViews.filter((gv) => {
              if (existingViews.some((ev) => ev.id === gv.id)) return false;
              const key = gv.table ? `${gv.source}:${gv.table.toLowerCase()}` : "";
              if (key && coveredKeys.has(key)) return false;
              return true;
            }),
          ]
        : generatedViews;

      const schemaDocs: ProjectSchemaDocs = {
        ...existing?.schema_docs,
        architecture_summary:
          existing?.schema_docs?.architecture_summary ||
          `nicePro 标准应用包（${item.appId}）：支持 SQLite / PostgreSQL / libSQL / Cloudflare D1 四库零改造运行；由 nicePro Cockpit 统一承担多库数据看板、探活监控与 Cloudflare 线上运维。`,
        tables: tablesDoc,
        views: mergedViews,
      };

      const profile: ProjectProfile = {
        id: existing?.id || item.appId,
        name: existing?.name || known?.name || `${item.appId} (nicePro)`,
        description: existing?.description || known?.desc || `nicePro 应用包 · ${item.tables.length} 张表`,
        worker_name: existing?.worker_name || "",
        d1_id: existing?.d1_id || "",
        d1_name: existing?.d1_name || "",
        r2_bucket: existing?.r2_bucket || "",
        r2_prefix: existing?.r2_prefix || "",
        local_worker_dir: existing?.local_worker_dir || "",
        local_files_dir: existing?.local_files_dir || item.localFilesDir || "",
        local_sqlite_path: item.localSqlitePath || existing?.local_sqlite_path || "",
        db_sources: existing?.db_sources,
        nicepro: niceproBinding,
        custom_domain: existing?.custom_domain || "",
        schema_docs: schemaDocs,
        updated_at: new Date().toISOString(),
      };

      if (matchIdx >= 0) list[matchIdx] = profile;
      else list.push(profile);
      touched.push(profile);
    }

    saveProjects(list);
    invalidateStudioCaches();
    return c.json({
      ok: true,
      count: touched.length,
      projects: touched,
      discovered_apps: apps.map((a) => ({
        app_id: a.appId,
        tables: a.tables.length,
        routes: a.listRoutes.length,
        base_url: a.baseUrl || null,
      })),
    });
  });

  /* ---- 手动挂载 / 移除额外数据库源（仅接受 SecretRef，严禁明文密码） ---- */
  app.post("/api/projects/:id/sources", async (c) => {
    const projectId = c.req.param("id");
    const list = loadProjects();
    const idx = list.findIndex((p) => p.id === projectId);
    if (idx < 0) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ ok: false, error: "请求体必须是合法 JSON 对象" }, 400);
    }
    try {
      const validated = validateManualDbSourceInput(body);
      const current = list[idx].db_sources || [];
      const existingIdx = current.findIndex((s) => s.id === validated.id);
      const nextSources = [...current];
      if (existingIdx >= 0) nextSources[existingIdx] = validated;
      else nextSources.push(validated);
      list[idx] = {
        ...list[idx],
        db_sources: nextSources,
        updated_at: new Date().toISOString(),
      };
      saveProjects(list);
      invalidateStudioCaches(projectId);
      return c.json({
        ok: true,
        source: validated,
        data_sources: resolveProjectDataSources(list[idx]).map(stripInternalSource),
      });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete("/api/projects/:id/sources/:sourceId", (c) => {
    const projectId = c.req.param("id");
    const rawSourceId = c.req.param("sourceId").replace(/^manual:/, "");
    const list = loadProjects();
    const idx = list.findIndex((p) => p.id === projectId);
    if (idx < 0) return c.json({ ok: false, error: "项目不存在" }, 404);
    const nextSources = (list[idx].db_sources || []).filter((s) => s.id !== rawSourceId);
    list[idx] = {
      ...list[idx],
      db_sources: nextSources,
      updated_at: new Date().toISOString(),
    };
    saveProjects(list);
    invalidateStudioCaches(projectId);
    return c.json({
      ok: true,
      data_sources: resolveProjectDataSources(list[idx]).map(stripInternalSource),
    });
  });

  /* ---- nicePro 实例实时探活（/health & /ready） ---- */
  app.get("/api/projects/:id/nicepro/status", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    if (!project.nicepro) {
      return c.json({ ok: true, bound: false });
    }
    const probe = project.nicepro.base_url
      ? await probeNiceProHealth(project.nicepro.base_url)
      : { online: false, ready: false, latency_ms: 0, error: "未配置运行中的 nicePro HTTP 地址" };

    const readyProvider =
      probe.ready_detail &&
      typeof probe.ready_detail === "object" &&
      "provider" in probe.ready_detail &&
      typeof (probe.ready_detail as Record<string, unknown>).provider === "string"
        ? String((probe.ready_detail as Record<string, unknown>).provider)
        : undefined;

    return c.json({
      ok: true,
      bound: true,
      app_id: project.nicepro.app_id,
      repo_dir: project.nicepro.repo_dir || "",
      base_url: project.nicepro.base_url || "",
      console_url: project.nicepro.console_url || "",
      active_engine: readyProvider || project.nicepro.active_engine || (project.d1_id ? "d1" : "sqlite"),
      ...probe,
    });
  });

  /* ---- Data Studio 统一多库概览 ---- */
  app.get("/api/projects/:id/studio/overview", (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const sqlitePath = project.local_sqlite_path || "";
    const sqliteExists = Boolean(sqlitePath && fs.existsSync(sqlitePath));
    const sqliteTables = sqliteExists ? listSqliteTablesDetailed(sqlitePath, project.schema_docs) : [];
    const sqliteSize = sqliteExists ? fs.statSync(sqlitePath).size : 0;

    const allSources = resolveProjectDataSources(project);
    const publicSources = allSources.map(stripInternalSource);
    const activeSource = publicSources.find((s) => s.active) || publicSources[0] || null;
    const views = getEffectiveViews(project, allSources);
    const declaredTables = Object.entries(project.schema_docs?.tables || {}).map(([name, doc]) => ({
      name,
      label: doc.label || name,
      description: doc.description || "",
      json_columns: doc.json_columns || [],
    }));

    return c.json({
      ok: true,
      project_id: project.id,
      project_name: project.name,
      nicepro: project.nicepro || null,
      active_source_id: activeSource?.id || null,
      data_sources: publicSources,
      declared_tables: declaredTables,
      saved_queries: project.schema_docs?.saved_queries || [],
      sources: {
        nicepro_http: {
          configured: Boolean(project.nicepro?.base_url),
          base_url: project.nicepro?.base_url || "",
          console_url: project.nicepro?.console_url || "",
          active_engine: project.nicepro?.active_engine || "",
        },
        sqlite: {
          configured: Boolean(sqlitePath),
          exists: sqliteExists,
          path: sqlitePath,
          size_bytes: sqliteSize,
          tables: sqliteTables.map((t) => ({
            name: t.name,
            row_count: t.row_count ?? 0,
            columns: (t.columns || []).map((col) => col.name),
          })),
        },
        d1: {
          configured: Boolean(project.d1_id),
          id: project.d1_id,
          name: project.d1_name,
        },
      },
      views,
    });
  });

  /* ---- 单数据源实时探查（表清单 / 行数 / 列结构 / 大小 / 延迟） ---- */
  app.get("/api/projects/:id/studio/source/:sourceId/inspect", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const sourceId = decodeURIComponent(c.req.param("sourceId"));
    const sources = resolveProjectDataSources(project);
    const target = sources.find((s) => s.id === sourceId);
    if (!target) return c.json({ ok: false, error: `数据源不存在：${sourceId}` }, 404);
    const forceRefresh = c.req.query("refresh") === "1";
    const inspected = await inspectDataSource(project, target, { forceRefresh });
    return c.json({ ok: true, cached: Boolean(inspected.cached), source: inspected });
  });

  /* ---- 多数据库跨引擎一致性对比（表行数横向对拍） ---- */
  app.get("/api/projects/:id/studio/compare", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const forceRefresh = c.req.query("refresh") === "1";
    const comparison = await compareProjectSources(project, { forceRefresh });
    return c.json({ ok: true, project_id: project.id, ...comparison });
  });

  /* ---- 跨数据库迁移预演（Dry-Run，严格只读） ---- */
  app.post("/api/projects/:id/studio/migrate/plan", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{
        source_id?: string;
        target_id?: string;
        mode?: MigrationMode;
        create_missing_tables?: boolean;
        tables?: string[];
      }>()
      .catch(() => ({} as Record<string, undefined>));
    try {
      const plan = await planCrossDbMigration(project, {
        source_id: String(body.source_id || ""),
        target_id: String(body.target_id || ""),
        mode: body.mode,
        create_missing_tables: body.create_missing_tables,
        tables: Array.isArray(body.tables) ? body.tables.map(String) : undefined,
      });
      return c.json({ ok: true, plan });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  /* ---- 跨数据库迁移执行（需明确选择表与模式，完成后自动回验） ---- */
  app.post("/api/projects/:id/studio/migrate/execute", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{
        source_id?: string;
        target_id?: string;
        tables?: string[];
        mode?: MigrationMode;
        create_missing_tables?: boolean;
        confirm_replace?: boolean;
      }>()
      .catch(() => ({} as Record<string, undefined>));
    try {
      const report = await executeCrossDbMigration(project, {
        source_id: String(body.source_id || ""),
        target_id: String(body.target_id || ""),
        tables: Array.isArray(body.tables) ? body.tables.map(String) : [],
        mode: body.mode,
        create_missing_tables: body.create_missing_tables,
        confirm_replace: Boolean(body.confirm_replace),
      });
      return c.json({ ok: report.ok, report });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  /* ---- 四库统一安全单行增删改（支持 dry_run 预览参数化 SQL，严禁覆盖脱敏占位符） ---- */
  app.post("/api/projects/:id/studio/row/insert", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{ source_id?: string; table?: string; values?: Record<string, unknown>; dry_run?: boolean }>()
      .catch(() => ({} as Record<string, undefined>));
    try {
      const result = await insertRowOnSource(project, {
        source_id: String(body.source_id || ""),
        table: String(body.table || ""),
        values: (body.values && typeof body.values === "object" ? body.values : {}) as Record<string, unknown>,
        dry_run: Boolean(body.dry_run),
      });
      return c.json(result);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/projects/:id/studio/row/update", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{
        source_id?: string;
        table?: string;
        pk?: Record<string, unknown>;
        changes?: Record<string, unknown>;
        dry_run?: boolean;
      }>()
      .catch(() => ({} as Record<string, undefined>));
    try {
      const result = await updateRowOnSource(project, {
        source_id: String(body.source_id || ""),
        table: String(body.table || ""),
        pk: (body.pk && typeof body.pk === "object" ? body.pk : {}) as Record<string, unknown>,
        changes: (body.changes && typeof body.changes === "object" ? body.changes : {}) as Record<string, unknown>,
        dry_run: Boolean(body.dry_run),
      });
      return c.json(result);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/projects/:id/studio/row/delete", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{
        source_id?: string;
        table?: string;
        pk?: Record<string, unknown>;
        confirm?: boolean;
        dry_run?: boolean;
      }>()
      .catch(() => ({} as Record<string, undefined>));
    try {
      const result = await deleteRowOnSource(project, {
        source_id: String(body.source_id || ""),
        table: String(body.table || ""),
        pk: (body.pk && typeof body.pk === "object" ? body.pk : {}) as Record<string, unknown>,
        confirm: Boolean(body.confirm),
        dry_run: Boolean(body.dry_run),
      });
      return c.json(result);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  /* ---- SQL 执行计划诊断（EXPLAIN QUERY PLAN / EXPLAIN FORMAT TEXT） ---- */
  app.post("/api/projects/:id/studio/explain", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{ source_id?: string; sql?: string }>()
      .catch(() => ({} as Record<string, undefined>));
    const sql = String(body.sql || "").trim();
    if (!sql) return c.json({ ok: false, error: "请输入要分析的 SELECT / WITH 语句" }, 400);
    const sources = resolveProjectDataSources(project);
    const target =
      (body.source_id ? sources.find((s) => s.id === body.source_id) : undefined) ||
      sources.find((s) => s.active && s.category === "sql") ||
      sources.find((s) => s.category === "sql");
    if (!target || target.category !== "sql") {
      return c.json({ ok: false, error: "找不到支持 SQL 执行计划的数据源" }, 400);
    }
    try {
      const plan = await explainReadOnlySqlOnSource(target, sql);
      return c.json({ ok: true, source_id: target.id, plan });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  /* ---- 收藏常用只读 SQL 持久化（写入 project.schema_docs.saved_queries） ---- */
  app.post("/api/projects/:id/studio/saved-queries", async (c) => {
    const projectId = c.req.param("id");
    const list = loadProjects();
    const idx = list.findIndex((p) => p.id === projectId);
    if (idx < 0) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{ label?: string; sql?: string }>()
      .catch(() => ({} as Record<string, undefined>));
    const label = String(body.label || "").trim().slice(0, 60);
    const sql = String(body.sql || "").trim();
    if (!label) return c.json({ ok: false, error: "请填写收藏名称" }, 400);
    if (!sql || !isReadOnlySql(sql)) {
      return c.json({ ok: false, error: "仅允许收藏合法的只读 SELECT / WITH 查询" }, 400);
    }
    const existing = list[idx].schema_docs?.saved_queries || [];
    const next = [...existing.filter((q) => q.label !== label), { label, sql }];
    list[idx] = {
      ...list[idx],
      schema_docs: { ...(list[idx].schema_docs || {}), saved_queries: next },
      updated_at: new Date().toISOString(),
    };
    saveProjects(list);
    return c.json({ ok: true, saved_queries: next });
  });

  app.delete("/api/projects/:id/studio/saved-queries", async (c) => {
    const projectId = c.req.param("id");
    const label = (c.req.query("label") || "").trim();
    if (!label) return c.json({ ok: false, error: "缺少要删除的收藏名称 label" }, 400);
    const list = loadProjects();
    const idx = list.findIndex((p) => p.id === projectId);
    if (idx < 0) return c.json({ ok: false, error: "项目不存在" }, 404);
    const existing = list[idx].schema_docs?.saved_queries || [];
    const next = existing.filter((q) => q.label !== label);
    list[idx] = {
      ...list[idx],
      schema_docs: { ...(list[idx].schema_docs || {}), saved_queries: next },
      updated_at: new Date().toISOString(),
    };
    saveProjects(list);
    return c.json({ ok: true, saved_queries: next });
  });

  /* ---- 表中文名 / 用途 / 列备注原地保存（持久化到 project.schema_docs.tables） ---- */
  app.post("/api/projects/:id/studio/table-doc", async (c) => {
    const projectId = c.req.param("id");
    const list = loadProjects();
    const idx = list.findIndex((p) => p.id === projectId);
    if (idx < 0) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{
        table?: string;
        label?: string;
        description?: string;
        column_notes?: Record<string, string>;
      }>()
      .catch(() => ({} as Record<string, undefined>));
    const table = String(body.table || "").trim();
    if (!table) return c.json({ ok: false, error: "缺少表名 table" }, 400);

    const prevDocs = list[idx].schema_docs || {};
    const prevTables = prevDocs.tables || {};
    const prev = prevTables[table];

    const cleanedCols: Record<string, string> = {};
    if (body.column_notes && typeof body.column_notes === "object") {
      for (const [k, v] of Object.entries(body.column_notes)) {
        const note = String(v ?? "").trim().slice(0, 160);
        if (note) cleanedCols[k] = note;
      }
    } else if (prev?.columns) {
      Object.assign(cleanedCols, prev.columns);
    }

    const nextDoc: TableDoc = {
      label: String(body.label ?? prev?.label ?? table).trim().slice(0, 80) || table,
      description: String(body.description ?? prev?.description ?? "").trim().slice(0, 300),
      json_columns: prev?.json_columns,
      columns: Object.keys(cleanedCols).length ? cleanedCols : undefined,
    };

    list[idx] = {
      ...list[idx],
      schema_docs: {
        ...prevDocs,
        tables: {
          ...prevTables,
          [table]: nextDoc,
        },
      },
      updated_at: new Date().toISOString(),
    };
    saveProjects(list);
    invalidateStudioCaches(projectId);
    return c.json({ ok: true, table, table_doc: nextDoc });
  });

  /* ---- Data Studio 统一查询（支持按表浏览 / 视图 / 自定义只读 SQL / nicePro HTTP） ---- */
  app.post("/api/projects/:id/studio/query", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const body = await c.req
      .json<{
        source_id?: string;
        view_id?: string;
        table?: string;
        source?: StudioSourceKind;
        sql?: string;
        endpoint?: string;
        envelope?: string;
        search?: string;
        page?: number;
        limit?: number;
        sort?: string;
        dir?: "ASC" | "DESC";
      }>()
      .catch(() => ({} as Record<string, undefined>));

    const allSources = resolveProjectDataSources(project);
    const views = getEffectiveViews(project, allSources);
    const view = body.view_id ? views.find((v) => v.id === body.view_id) : undefined;

    // 1. 定位目标数据源对象
    let selectedSource = body.source_id
      ? allSources.find((s) => s.id === body.source_id)
      : view?.source_id
      ? allSources.find((s) => s.id === view.source_id)
      : undefined;

    if (!selectedSource) {
      const desiredKind = view?.source || body.source;
      if (desiredKind) {
        selectedSource = allSources.find((s) => s.kind === desiredKind);
      }
    }
    if (!selectedSource) {
      selectedSource = allSources.find((s) => s.active) || allSources[0];
    }

    // 2. 分支 A：按表分页浏览（通吃 SQLite / PostgreSQL / libSQL / Cloudflare D1）
    if (body.table && selectedSource && selectedSource.category === "sql") {
      const browsed = await browseTableOnSource(project, selectedSource, body.table, {
        page: body.page,
        limit: body.limit,
        search: body.search,
        sort: body.sort,
        dir: body.dir,
      });
      const tableDoc = project.schema_docs?.tables?.[body.table];
      const kpis = [
        { label: `${tableDoc?.label || body.table}总行数`, value: browsed.total, tone: "accent" },
        { label: "当前页显示", value: browsed.rows.length, unit: "条", tone: "neutral" },
        { label: "查询耗时", value: browsed.duration_ms, unit: "ms", tone: "ok" },
        { label: "数据引擎", value: selectedSource.engine_label, tone: "neutral" },
      ];
      return c.json({
        ok: true,
        mode: "table",
        source_id: selectedSource.id,
        source: selectedSource.kind,
        engine_label: selectedSource.engine_label,
        table: browsed.table,
        pk: browsed.pk,
        column_meta: browsed.columns,
        columns: browsed.columns.length
          ? browsed.columns.map((col) => col.name)
          : browsed.rows.length
          ? Object.keys(browsed.rows[0])
          : [],
        rows: browsed.rows,
        total: browsed.total,
        page: browsed.page,
        limit: browsed.limit,
        total_returned: browsed.rows.length,
        duration_ms: browsed.duration_ms,
        kpis,
        view: null,
      });
    }

    // 3. 分支 B：视图 / 自定义只读 SQL / nicePro HTTP
    const sourceKind: StudioSourceKind =
      selectedSource?.kind ||
      view?.source ||
      body.source ||
      (project.nicepro?.base_url ? "nicepro_http" : project.local_sqlite_path ? "sqlite" : "d1");

    const runSql = async (q: string) => {
      if (selectedSource && selectedSource.category === "sql") {
        return executeReadOnlySqlOnSource(selectedSource, q);
      }
      if (sourceKind === "sqlite") {
        if (!project.local_sqlite_path) throw new Error("该项目未配置本地 SQLite 路径");
        return queryLocalSqlite(project.local_sqlite_path, q);
      }
      if (sourceKind === "d1") {
        if (!project.d1_id) throw new Error("该项目未绑定 Cloudflare D1 数据库");
        return queryD1ViaCloudflare(project.d1_id, q);
      }
      throw new Error(`找不到可用的 ${sourceKind} 数据源`);
    };

    let main: { rows: Array<Record<string, unknown>>; duration_ms: number };
    if (sourceKind === "nicepro_http") {
      const baseUrl = project.nicepro?.base_url || "";
      const endpoint = view?.endpoint || body.endpoint || "";
      if (!baseUrl) {
        throw new Error("该项目未配置运行中的 nicePro HTTP 地址（可在 nicepro.deploy.json 配置 listen.port）");
      }
      if (!endpoint) throw new Error("缺少 nicePro HTTP 接口路径");
      main = await queryNiceProHttp(baseUrl, endpoint, view?.envelope || body.envelope);
    } else {
      const sql = (body.sql || view?.sql || "").trim();
      if (!sql) return c.json({ ok: false, error: "缺少查询语句、表名或视图 ID" }, 400);
      if (!isReadOnlySql(sql)) {
        return c.json({ ok: false, error: "数据看板仅允许只读 SELECT / WITH 查询" }, 400);
      }
      main = await runSql(sql);
    }

    let rows = main.rows;
    const kw = (body.search || "").trim().toLowerCase();
    if (kw) {
      rows = rows.filter((r) =>
        Object.values(r).some((val) => String(val ?? "").toLowerCase().includes(kw))
      );
    }

    const kpis: Array<{ label: string; value: string | number; unit?: string; tone?: string }> = [];
    if (sourceKind === "nicepro_http") {
      kpis.push({ label: "接口返回记录", value: rows.length, tone: "accent" });
      kpis.push({ label: "接口响应耗时", value: main.duration_ms, unit: "ms", tone: "ok" });
      if (project.nicepro?.active_engine) {
        kpis.push({ label: "底层数据引擎", value: project.nicepro.active_engine.toUpperCase(), tone: "neutral" });
      }
    } else if (view?.kpis?.length && !body.sql) {
      const kpiResults = await Promise.all(
        view.kpis.map(async (kpi) => {
          try {
            const r = await runSql(kpi.sql);
            const first = r.rows[0];
            const val = first ? Object.values(first)[0] : 0;
            return {
              label: kpi.label,
              value: typeof val === "number" || typeof val === "string" ? val : String(val ?? 0),
              unit: kpi.unit,
              tone: kpi.tone || "neutral",
            };
          } catch {
            return { label: kpi.label, value: "—", unit: kpi.unit, tone: "neutral" };
          }
        })
      );
      kpis.push(...kpiResults);
    } else {
      kpis.push({ label: "返回记录数", value: rows.length, tone: "accent" });
      kpis.push({ label: "执行耗时", value: main.duration_ms, unit: "ms", tone: "ok" });
      if (selectedSource) {
        kpis.push({ label: "数据引擎", value: selectedSource.engine_label, tone: "neutral" });
      }
    }

    const columns = rows.length ? Object.keys(rows[0]) : [];
    return c.json({
      ok: true,
      mode: body.sql ? "sql" : "view",
      source_id: selectedSource?.id || null,
      source: sourceKind,
      engine_label: selectedSource?.engine_label || sourceKind,
      view: view || null,
      kpis,
      columns,
      rows,
      total: rows.length,
      total_returned: rows.length,
      duration_ms: main.duration_ms,
    });
  });

  /* ---- 自动健康巡检与告警（Cloudflare Worker + nicePro 服务 + 多数据库源） ---- */
  app.post("/api/projects/:id/patrol", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    const alerts: Array<{ level: "warn" | "critical"; source: string; message: string }> = [];
    let workerMetrics: Record<string, unknown> | null = null;
    let niceproHealth: Record<string, unknown> | null = null;

    if (project.worker_name) {
      try {
        const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const query = `query($acc: String!, $script: String!, $since: Time!) {
          viewer { accounts(filter: { accountTag: $acc }) {
            workersInvocationsAdaptive(limit: 100, filter: { scriptName: $script, datetime_geq: $since }) {
              sum { requests errors subrequests }
            }
          }}
        }`;
        const data = await cfGraphQL<{
          viewer?: {
            accounts?: Array<{
              workersInvocationsAdaptive?: Array<{ sum?: { requests?: number; errors?: number } }>;
            }>;
          };
        }>(query, { script: project.worker_name, since });
        const rows = data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
        let reqs = 0;
        let errs = 0;
        for (const r of rows) {
          reqs += r.sum?.requests || 0;
          errs += r.sum?.errors || 0;
        }
        const errRate = reqs > 0 ? Number(((errs / reqs) * 100).toFixed(2)) : 0;
        workerMetrics = { requests_24h: reqs, errors_24h: errs, error_rate_pct: errRate };
        if (errs >= 10 || errRate >= 5) {
          alerts.push({
            level: errRate >= 10 ? "critical" : "warn",
            source: "worker",
            message: `Worker ${project.worker_name} 近 24h 错误 ${errs} 次（错误率 ${errRate}%）`,
          });
        }
      } catch (e) {
        alerts.push({
          level: "warn",
          source: "worker",
          message: `读取 Worker 指标失败：${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }

    if (project.nicepro?.base_url) {
      const probe = await probeNiceProHealth(project.nicepro.base_url);
      niceproHealth = probe;
      if (!probe.online) {
        alerts.push({
          level: "warn",
          source: "nicepro",
          message: `nicePro 服务未响应（${project.nicepro.base_url}）：${probe.error || "连接失败"}`,
        });
      } else if (!probe.ready) {
        alerts.push({
          level: "warn",
          source: "nicepro",
          message: `nicePro /health 在线但 /ready 未就绪（请检查数据库连接）`,
        });
      }
    }

    const dataSources = resolveProjectDataSources(project);
    for (const src of dataSources) {
      if (src.status === "needs_env") {
        alerts.push({
          level: "warn",
          source: src.id,
          message: `${src.label}：${src.status_text}`,
        });
      }
    }

    const status = alerts.some((a) => a.level === "critical")
      ? "critical"
      : alerts.length
      ? "warn"
      : "ok";
    const summaryText = alerts.length
      ? `[${project.name}] 巡检发现 ${alerts.length} 项提醒：${alerts.map((a) => a.message).join("；")}`
      : `[${project.name}] 巡检正常，已识别 ${dataSources.length} 个数据源，状态健康。`;

    return c.json({
      ok: true,
      project_id: project.id,
      project_name: project.name,
      checked_at: new Date().toISOString(),
      status,
      alerts,
      worker_metrics: workerMetrics,
      nicepro_health: niceproHealth,
      sources_count: dataSources.length,
      message: summaryText,
    });
  });
}
