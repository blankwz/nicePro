import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 项目根 = src/ 的上一级：data/backups 不再依赖启动时 cwd，
// 换目录启动不会再"丢"项目数据。可用 CF_COCKPIT_HOME 重定向（测试亦用它隔离）。
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME_DIR = process.env.CF_COCKPIT_HOME?.trim()
  ? path.resolve(process.env.CF_COCKPIT_HOME.trim())
  : PROJECT_ROOT;
export const DATA_DIR = path.join(HOME_DIR, "data");
export const BACKUP_DIR = path.join(HOME_DIR, "backups");
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

export interface TableDoc {
  label: string;
  description: string;
  json_columns?: string[];
  columns?: Record<string, string>;
}

export interface SavedQueryDoc {
  label: string;
  sql: string;
  description?: string;
}

export interface DataViewKpi {
  label: string;
  sql: string;
  unit?: string;
  tone?: "neutral" | "ok" | "warn" | "err" | "accent";
}

export type StudioSourceKind = "d1" | "sqlite" | "postgres" | "libsql" | "nicepro_http";

export interface DataViewConfig {
  id: string;
  title: string;
  description?: string;
  source: StudioSourceKind;
  source_id?: string;
  table?: string;
  layout: "table" | "cards" | "timeline";
  sql?: string;
  endpoint?: string;
  envelope?: string;
  title_field?: string;
  subtitle_field?: string;
  status_field?: string;
  time_field?: string;
  badge_field?: string;
  json_fields?: string[];
  image_field?: string;
  kpis?: DataViewKpi[];
}

export interface ProjectDbSourceConfig {
  id: string;
  label: string;
  provider: "sqlite" | "postgres" | "libsql" | "d1";
  transport?: string;
  dataset_id?: string;
  connection?: Record<string, string | number | boolean>;
  secret_refs?: Record<string, string>;
}

export interface NiceProBinding {
  repo_dir?: string;
  app_id: string;
  app_dir?: string;
  deploy_config?: string;
  base_url?: string;
  console_url?: string;
  state_file?: string;
  active_engine?: string;
}

export interface ProjectSchemaDocs {
  architecture_summary?: string;
  deploy_notes?: string;
  tables?: Record<string, TableDoc>;
  r2_prefixes?: Record<string, string>;
  saved_queries?: SavedQueryDoc[];
  views?: DataViewConfig[];
}

export interface ProjectProfile {
  id: string;
  name: string;
  description: string;
  worker_name: string;
  d1_id: string;
  d1_name: string;
  r2_bucket: string;
  r2_prefix: string;
  local_worker_dir: string;
  local_files_dir: string;
  local_sqlite_path?: string;
  db_sources?: ProjectDbSourceConfig[];
  nicepro?: NiceProBinding;
  custom_domain: string;
  schema_docs?: ProjectSchemaDocs;
  updated_at: string;
}

export interface SyncHistoryRecord {
  id: string;
  kind:
    | "r2_push"
    | "r2_pull"
    | "d1_backup"
    | "d1_restore"
    | "d1_timetravel"
    | "worker_deploy"
    | "worker_rollback"
    | "cross_db_migrate"
    | "studio_row_write";
  target: string;
  status: "ok" | "error";
  summary: string;
  detail?: Record<string, unknown>;
  created_at: string;
  duration_ms: number;
}

export interface SqlHistoryItem {
  id: string;
  db_id: string;
  sql: string;
  created_at: string;
}

export interface StoredLogEntry {
  id: string;
  worker: string;
  timestamp: string;
  outcome: string;
  is_error: boolean;
  method: string;
  url: string;
  status: number | null;
  logs: Array<{ level: string; message: unknown[] }>;
  exceptions: Array<{ name: string; message: string }>;
  raw: Record<string, unknown>;
}

const PROJECTS_FILE = path.join(DATA_DIR, "projects.json");
const SYNC_HIST_FILE = path.join(DATA_DIR, "sync-history.json");
const SQL_HIST_FILE = path.join(DATA_DIR, "sql-history.json");
const LOGS_FILE = path.join(DATA_DIR, "tail-logs.ndjson");

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(file: string, data: unknown): void {
  // 原子写：先写临时文件再替换，避免进程中断留下截断 JSON 后被静默回退为空数据覆盖。
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  fs.renameSync(tmp, file);
}

const DEFAULT_HAMSTER_DOCS: ProjectSchemaDocs = {
  architecture_summary:
    "仓鼠窝云原生版：由 Cloudflare Worker (Hono) 托管全部 /api/* 与 static/ 前端；D1 存文档型馆藏与三区数据（JSON 存在 data 列）；R2 存附件、网页快照与每日定时备份；Cron 每 5 分钟重试 Webhook 并执行每日 R2 快照。",
  deploy_notes:
    "1) 若修改了 static/ 前端文件，先提升 static/sw.js 的 CACHE 版本号并同步到 client/internal/gui/assets/；2) 新增 SQL 迁移文件时勾选「先执行 D1 迁移」；3) 桌面端 exe 代码改动需另外运行 client\\build.cmd。",
  tables: {
    items: {
      label: "正式馆藏库",
      description: "所有已归档收藏（链接/GitHub仓库/提示词/笔记），完整对象在 data 列",
      json_columns: ["data"],
    },
    item_tags: {
      label: "合集与标签索引",
      description: "每条馆藏的标签与合集映射（合集以「合集/xxx」存储），供 Feed 与筛选高速查询",
    },
    inbox: {
      label: "收件箱",
      description: "浏览器插件/快捷键临时囤入的待分诊条目，分诊后转入 items 或 tasks",
      json_columns: ["data"],
    },
    tasks: {
      label: "待办看板",
      description: "open / doing / done 三态任务卡片，与馆藏库隔离",
      json_columns: ["data"],
    },
    clipboard: {
      label: "剪贴板暂存",
      description: "随手粘贴的草稿原料区",
      json_columns: ["data"],
    },
    annotations: {
      label: "阅读高亮与批注",
      description: "按 item_id 关联的摘录高亮和批注",
      json_columns: ["data"],
    },
    access_tokens: {
      label: "分权接入令牌",
      description: "给 LessonDeck/插件/MCP 发放的 htk_ 令牌（仅存 SHA-256 哈希与 scopes）",
      json_columns: ["scopes"],
    },
    webhooks: {
      label: "Webhook 订阅配置",
      description: "外部事件推送目标 URL、签名密钥与过滤规则",
      json_columns: ["data"],
    },
    webhook_events: {
      label: "Webhook 投递队列",
      description: "最近 500 条事件投递状态（pending/delivered/dead）与重试时间",
      json_columns: ["data"],
    },
    kv_meta: {
      label: "系统偏好与元数据",
      description: "存 prefs、ai_config、last_backup_date 等全局键值",
      json_columns: ["value"],
    },
  },
  r2_prefixes: {
    "files/": "馆藏、收件箱、待办上传的图片与附件（343+ 文件）",
    "backups/": "每日 Cron 自动导出或手动触发的全库 JSON 快照",
    "snapshots/": "网页离线 HTML 快照缓存",
    "reader/": "阅读器抽取的正文 JSON 缓存",
  },
  saved_queries: [
    {
      label: "最近 20 条在册馆藏",
      sql: "SELECT id, type, title, source, created_at FROM items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20;",
    },
    {
      label: "各合集条目数量统计",
      sql: "SELECT tag AS collection, COUNT(*) AS cnt FROM item_tags WHERE tag LIKE '合集/%' GROUP BY tag ORDER BY cnt DESC;",
    },
    {
      label: "查看未撤销的接入令牌",
      sql: "SELECT id, name, scopes, created_at FROM access_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC;",
    },
    {
      label: "收件箱待分诊数量",
      sql: "SELECT COUNT(*) AS pending_inbox FROM inbox WHERE deleted_at IS NULL;",
    },
  ],
  views: [
    {
      id: "hamster-items",
      title: "正式馆藏画廊",
      description: "按最新入库展示已归档收藏，点击任意卡片检视完整 JSON",
      source: "d1",
      layout: "cards",
      sql: "SELECT id, type, title, source, created_at, data FROM items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 60;",
      title_field: "title",
      subtitle_field: "source",
      badge_field: "type",
      time_field: "created_at",
      json_fields: ["data"],
      kpis: [
        { label: "在册馆藏总数", sql: "SELECT COUNT(*) AS v FROM items WHERE deleted_at IS NULL;", tone: "accent" },
        { label: "收件箱待分诊", sql: "SELECT COUNT(*) AS v FROM inbox WHERE deleted_at IS NULL;", tone: "warn" },
        { label: "待办任务总数", sql: "SELECT COUNT(*) AS v FROM tasks WHERE deleted_at IS NULL;", tone: "ok" },
      ],
    },
    {
      id: "hamster-inbox",
      title: "收件箱待分诊",
      description: "浏览器插件与快捷键囤入的待分诊条目",
      source: "d1",
      layout: "timeline",
      sql: "SELECT id, title, source, created_at, data FROM inbox WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 50;",
      title_field: "title",
      subtitle_field: "source",
      time_field: "created_at",
      json_fields: ["data"],
    },
  ],
};

let projectsCache: { mtimeMs: number; size: number; data: ProjectProfile[] } | null = null;

export function loadProjects(): ProjectProfile[] {
  if (!fs.existsSync(PROJECTS_FILE)) {
    const seed: ProjectProfile[] = [];
    if (fs.existsSync("G:\\AICODE\\202611_fav\\worker")) {
      seed.push({
        id: "hamster-nest",
        name: "仓鼠窝 (Hamster Nest)",
        description: "个人收藏库 · Workers + D1 + R2",
        worker_name: "hamster-nest",
        d1_id: "c8916c97-16ef-437d-9cf8-fb49227e0841",
        d1_name: "hamster-nest-db",
        r2_bucket: "hamster-nest-files",
        r2_prefix: "files",
        local_worker_dir: "G:\\AICODE\\202611_fav\\worker",
        local_files_dir: "G:\\AICODE\\202611_fav\\data\\files",
        custom_domain: "https://fav.blank8.win",
        schema_docs: DEFAULT_HAMSTER_DOCS,
        updated_at: new Date().toISOString(),
      });
    }
    writeJsonFile(PROJECTS_FILE, seed);
    projectsCache = null;
    return seed;
  }
  try {
    const st = fs.statSync(PROJECTS_FILE);
    if (projectsCache && projectsCache.mtimeMs === st.mtimeMs && projectsCache.size === st.size) {
      return projectsCache.data;
    }
    const list = readJsonFile<ProjectProfile[]>(PROJECTS_FILE, []);
    let changed = false;
    for (const p of list) {
      if (p.id === "hamster-nest") {
        if (!p.schema_docs) {
          p.schema_docs = DEFAULT_HAMSTER_DOCS;
          changed = true;
        } else if (!p.schema_docs.views?.length) {
          p.schema_docs.views = DEFAULT_HAMSTER_DOCS.views;
          changed = true;
        }
      }
    }
    if (changed) {
      writeJsonFile(PROJECTS_FILE, list);
      const st2 = fs.statSync(PROJECTS_FILE);
      projectsCache = { mtimeMs: st2.mtimeMs, size: st2.size, data: list };
    } else {
      projectsCache = { mtimeMs: st.mtimeMs, size: st.size, data: list };
    }
    return list;
  } catch {
    return readJsonFile<ProjectProfile[]>(PROJECTS_FILE, []);
  }
}

export function saveProjects(list: ProjectProfile[]): void {
  writeJsonFile(PROJECTS_FILE, list);
  try {
    const st = fs.statSync(PROJECTS_FILE);
    projectsCache = { mtimeMs: st.mtimeMs, size: st.size, data: list };
  } catch {
    projectsCache = null;
  }
}

export function getProjectById(id: string): ProjectProfile | undefined {
  return loadProjects().find((p) => p.id === id);
}

export function loadSyncHistory(): SyncHistoryRecord[] {
  return readJsonFile<SyncHistoryRecord[]>(SYNC_HIST_FILE, []);
}

export function appendSyncHistory(
  rec: Omit<SyncHistoryRecord, "id" | "created_at">
): SyncHistoryRecord {
  const list = loadSyncHistory();
  const full: SyncHistoryRecord = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    created_at: new Date().toISOString(),
    ...rec,
  };
  list.unshift(full);
  writeJsonFile(SYNC_HIST_FILE, list.slice(0, 200));
  return full;
}

export function loadSqlHistory(): SqlHistoryItem[] {
  return readJsonFile<SqlHistoryItem[]>(SQL_HIST_FILE, []);
}

export function saveSqlHistory(list: SqlHistoryItem[]): void {
  writeJsonFile(SQL_HIST_FILE, list.slice(0, 100));
}

export function appendLogEntry(entry: StoredLogEntry): void {
  try {
    fs.appendFileSync(LOGS_FILE, JSON.stringify(entry) + "\n", "utf-8");
    const st = fs.statSync(LOGS_FILE);
    if (st.size > 5 * 1024 * 1024) {
      const lines = fs.readFileSync(LOGS_FILE, "utf-8").trim().split("\n");
      fs.writeFileSync(LOGS_FILE, lines.slice(-1500).join("\n") + "\n", "utf-8");
    }
  } catch {}
}

export function queryStoredLogs(opts: {
  worker?: string;
  onlyErrors?: boolean;
  q?: string;
  limit?: number;
}): StoredLogEntry[] {
  if (!fs.existsSync(LOGS_FILE)) return [];
  const lines = fs.readFileSync(LOGS_FILE, "utf-8").trim().split("\n").filter(Boolean);
  const out: StoredLogEntry[] = [];
  const limit = Math.max(1, Math.min(opts.limit || 200, 1000));
  const needle = (opts.q || "").trim().toLowerCase();
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const row = JSON.parse(lines[i]) as StoredLogEntry;
      if (opts.worker && row.worker !== opts.worker) continue;
      if (opts.onlyErrors && !row.is_error) continue;
      if (needle && !JSON.stringify(row).toLowerCase().includes(needle)) continue;
      out.push(row);
    } catch {}
  }
  return out;
}
