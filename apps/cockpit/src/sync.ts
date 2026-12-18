import type { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { cfFetch, cfRawFetch } from "./cf.js";
import { isSafeIdentifier, safeJoinLocalPath } from "./security.js";
import {
  BACKUP_DIR,
  type ProjectProfile,
  appendSyncHistory,
  loadProjects,
  loadSyncHistory,
  saveProjects,
} from "./store.js";
import { invalidateStudioCaches } from "./studio-engines.js";

export function encodeR2Key(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

export interface RestoreStatement {
  sql: string;
  params: unknown[];
  /** 目标表（未转义的原名），供执行方统计每表进度。 */
  table: string;
  /** 该语句写入的行数（DELETE 为 0）。 */
  rows: number;
}

/**
 * 构造快照恢复语句（纯函数，便于单测）：
 * - merge：逐表 INSERT OR REPLACE（upsert，保留快照点之后新增的行）
 * - replace：每表先 DELETE 全表再写入，恢复后数据库与快照一致（真正的"覆盖恢复"）
 * 多行合并为单条 INSERT，每 50 行一批降低 D1 API 限流风险。
 */
export function buildRestoreStatements(
  tables: Record<string, Array<Record<string, unknown>>>,
  tableOrder: string[],
  mode: "merge" | "replace"
): RestoreStatement[] {
  const CHUNK = 50;
  const out: RestoreStatement[] = [];
  for (const table of tableOrder) {
    const rows = tables[table] || [];
    const safeTable = table.replace(/"/g, '""');
    if (mode === "replace") out.push({ sql: `DELETE FROM "${safeTable}"`, params: [], table, rows: 0 });
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const cols = Object.keys(chunk[0]);
      if (!cols.length) continue;
      const colSql = cols.map((col) => `"${col.replace(/"/g, '""')}"`).join(", ");
      const placeholderRow = `(${cols.map(() => "?").join(", ")})`;
      const params = chunk.flatMap((row) =>
        cols.map((col) => {
          const v = row[col];
          if (v === undefined) return null;
          if (typeof v === "object" && v !== null) return JSON.stringify(v);
          return v;
        })
      );
      out.push({
        sql: `INSERT OR REPLACE INTO "${safeTable}" (${colSql}) VALUES ${chunk.map(() => placeholderRow).join(", ")}`,
        params,
        table,
        rows: chunk.length,
      });
    }
  }
  return out;
}

function guessMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
  };
  return map[ext] || "application/octet-stream";
}

function listLocalFiles(rootDir: string): Map<string, { fullPath: string; size: number; mtime: string }> {
  const out = new Map<string, { fullPath: string; size: number; mtime: string }>();
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir: string, relBase: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        out.set(rel, { fullPath: full, size: st.size, mtime: st.mtime.toISOString() });
      }
    }
  };
  walk(rootDir, "");
  return out;
}

async function listAllRemoteR2(
  bucket: string,
  prefix: string
): Promise<Map<string, { key: string; size: number; last_modified: string }>> {
  const out = new Map<string, { key: string; size: number; last_modified: string }>();
  const normPrefix = prefix.replace(/^\/+|\/+$/g, "");
  const queryPrefix = normPrefix ? `${normPrefix}/` : "";
  let cursor = "";

  for (let page = 0; page < 50; page++) {
    const qs = new URLSearchParams({ per_page: "1000" });
    if (queryPrefix) qs.set("prefix", queryPrefix);
    if (cursor) qs.set("cursor", cursor);
    const resp = await cfRawFetch(
      `/accounts/{account_id}/r2/buckets/${encodeURIComponent(bucket)}/objects?${qs.toString()}`
    );
    const json = (await resp.json()) as {
      success?: boolean;
      result?: Array<{ key: string; size: number; last_modified?: string }>;
      result_info?: { cursor?: string; is_truncated?: boolean };
      errors?: Array<{ message: string }>;
    };
    if (!resp.ok || json.success === false) {
      throw new Error(json.errors?.[0]?.message || `R2 list HTTP ${resp.status}`);
    }
    for (const obj of json.result || []) {
      const rel = queryPrefix && obj.key.startsWith(queryPrefix)
        ? obj.key.slice(queryPrefix.length)
        : obj.key;
      if (!rel) continue;
      out.set(rel, { key: obj.key, size: obj.size || 0, last_modified: obj.last_modified || "" });
    }
    if (!json.result_info?.is_truncated || !json.result_info?.cursor) break;
    cursor = json.result_info.cursor;
  }
  return out;
}

export function registerSyncRoutes(app: Hono): void {
  /* ---- Project Profiles ---- */
  app.get("/api/projects", (c) => c.json({ ok: true, projects: loadProjects() }));

  app.post("/api/projects", async (c) => {
    const body = await c.req.json<Partial<ProjectProfile>>().catch((): Partial<ProjectProfile> => ({}));
    const name = String(body.name || "").trim();
    if (!name) return c.json({ ok: false, error: "项目名称不能为空" }, 400);
    const list = loadProjects();
    const explicitId = String(body.id || "").trim();
    let id =
      explicitId ||
      name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") ||
      `proj-${Date.now().toString(36)}`;
    // 新建项目（未显式传 id）时若 slug 冲突，自动追加后缀，避免误覆盖已有项目
    if (!explicitId && list.some((p) => p.id === id)) {
      id = `${id}-${Date.now().toString(36).slice(-4)}`;
    }
    const profile: ProjectProfile = {
      id,
      name,
      description: String(body.description || ""),
      worker_name: String(body.worker_name || "").trim(),
      d1_id: String(body.d1_id || "").trim(),
      d1_name: String(body.d1_name || "").trim(),
      r2_bucket: String(body.r2_bucket || "").trim(),
      r2_prefix: String(body.r2_prefix || "").trim(),
      local_worker_dir: String(body.local_worker_dir || "").trim(),
      local_files_dir: String(body.local_files_dir || "").trim(),
      local_sqlite_path: String(body.local_sqlite_path || "").trim(),
      db_sources: Array.isArray(body.db_sources) ? body.db_sources : undefined,
      nicepro: body.nicepro,
      custom_domain: String(body.custom_domain || "").trim(),
      updated_at: new Date().toISOString(),
    };
    // 与 AI 导入同规则：会进入部署/迁移命令行的资源名必须是严格标识符。
    for (const field of ["worker_name", "d1_name", "r2_bucket"] as const) {
      const value = profile[field];
      if (value && !isSafeIdentifier(value)) {
        return c.json(
          { ok: false, error: `${field}「${value}」不合法：仅允许字母、数字、- 和 _（该值会进入部署命令行）` },
          400
        );
      }
    }
    const idx = list.findIndex((p) => p.id === id);
    if (idx >= 0) {
      profile.schema_docs = list[idx].schema_docs;
      if (!Object.hasOwn(body, "custom_domain")) profile.custom_domain = list[idx].custom_domain;
      if (!Object.hasOwn(body, "local_sqlite_path")) profile.local_sqlite_path = list[idx].local_sqlite_path;
      if (!Object.hasOwn(body, "db_sources")) profile.db_sources = list[idx].db_sources;
      if (!Object.hasOwn(body, "nicepro")) profile.nicepro = list[idx].nicepro;
      list[idx] = profile;
    }
    else list.push(profile);
    saveProjects(list);
    invalidateStudioCaches(id);
    return c.json({ ok: true, project: profile });
  });

  app.delete("/api/projects/:id", (c) => {
    const id = c.req.param("id");
    const list = loadProjects().filter((p) => p.id !== id);
    saveProjects(list);
    invalidateStudioCaches(id);
    return c.json({ ok: true });
  });

  /* ---- Sync History ---- */
  app.get("/api/sync/history", (c) => c.json({ ok: true, history: loadSyncHistory() }));

  /* ---- R2 Local <-> Cloud Diff & Incremental Sync ---- */
  app.post("/api/sync/r2/diff", async (c) => {
    const body = await c.req
      .json<{ local_dir?: string; bucket?: string; prefix?: string }>()
      .catch((): { local_dir?: string; bucket?: string; prefix?: string } => ({}));
    const localDir = String(body.local_dir || "").trim();
    const bucket = String(body.bucket || "").trim();
    const prefix = String(body.prefix || "").trim();
    if (!localDir || !bucket) return c.json({ ok: false, error: "需要指定 local_dir 和 bucket" }, 400);
    if (!fs.existsSync(localDir)) return c.json({ ok: false, error: `本地目录不存在：${localDir}` }, 400);

    const localMap = listLocalFiles(localDir);
    const remoteMap = await listAllRemoteR2(bucket, prefix);

    const toUpload: Array<{ rel: string; size: number; reason: string }> = [];
    const toDownload: Array<{ rel: string; size: number; reason: string }> = [];
    let unchanged = 0;

    for (const [rel, loc] of localMap) {
      const rem = remoteMap.get(rel);
      if (!rem) toUpload.push({ rel, size: loc.size, reason: "云端缺失" });
      else if (rem.size !== loc.size) toUpload.push({ rel, size: loc.size, reason: `大小不同 (${loc.size} vs ${rem.size})` });
      else unchanged++;
    }
    for (const [rel, rem] of remoteMap) {
      if (!localMap.has(rel)) {
        toDownload.push({ rel, size: rem.size, reason: "本地缺失" });
      }
    }

    return c.json({
      ok: true,
      local_count: localMap.size,
      remote_count: remoteMap.size,
      unchanged_count: unchanged,
      to_upload: toUpload,
      to_download: toDownload,
    });
  });

  app.post("/api/sync/r2/run", async (c) => {
    const t0 = Date.now();
    const body = await c.req
      .json<{ local_dir?: string; bucket?: string; prefix?: string; direction?: "push" | "pull" }>()
      .catch((): { local_dir?: string; bucket?: string; prefix?: string; direction?: "push" | "pull" } => ({}));
    const localDir = String(body.local_dir || "").trim();
    const bucket = String(body.bucket || "").trim();
    const prefix = String(body.prefix || "").trim().replace(/^\/+|\/+$/g, "");
    const direction = body.direction === "pull" ? "pull" : "push";

    if (!localDir || !bucket) return c.json({ ok: false, error: "需要指定 local_dir 和 bucket" }, 400);
    fs.mkdirSync(localDir, { recursive: true });

    const localMap = listLocalFiles(localDir);
    const remoteMap = await listAllRemoteR2(bucket, prefix);

    let transferred = 0;
    let skipped = 0;
    const errors: string[] = [];

    if (direction === "push") {
      const queue: Array<{ rel: string; fullPath: string }> = [];
      for (const [rel, loc] of localMap) {
        const rem = remoteMap.get(rel);
        if (rem && rem.size === loc.size) {
          skipped++;
          continue;
        }
        queue.push({ rel, fullPath: loc.fullPath });
      }
      // 6 并发增量上传
      const workers = Array.from({ length: Math.min(6, Math.max(1, queue.length)) }, async () => {
        while (queue.length) {
          const job = queue.shift()!;
          const key = prefix ? `${prefix}/${job.rel}` : job.rel;
          try {
            const buf = fs.readFileSync(job.fullPath);
            const resp = await cfRawFetch(
              `/accounts/{account_id}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodeR2Key(key)}`,
              { method: "PUT", headers: { "Content-Type": guessMime(job.rel) }, body: buf }
            );
            if (!resp.ok) errors.push(`${key}: HTTP ${resp.status}`);
            else transferred++;
          } catch (e) {
            errors.push(`${key}: ${String(e)}`);
          }
        }
      });
      await Promise.all(workers);
    } else {
      const queue: Array<{ rel: string; key: string }> = [];
      for (const [rel, rem] of remoteMap) {
        const loc = localMap.get(rel);
        if (loc && loc.size === rem.size) {
          skipped++;
          continue;
        }
        queue.push({ rel, key: rem.key });
      }
      const workers = Array.from({ length: Math.min(6, Math.max(1, queue.length)) }, async () => {
        while (queue.length) {
          const job = queue.shift()!;
          try {
            const resp = await cfRawFetch(
              `/accounts/{account_id}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodeR2Key(job.key)}`
            );
            if (!resp.ok) {
              errors.push(`${job.key}: HTTP ${resp.status}`);
              continue;
            }
            // R2 key 完全由上传方决定，可能包含 ../ 等穿越段：落盘前强制 containment 校验。
            const dest = safeJoinLocalPath(localDir, job.rel);
            if (!dest) {
              errors.push(`${job.key}: 对象 key 逃逸本地目录，已跳过`);
              continue;
            }
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const arr = Buffer.from(await resp.arrayBuffer());
            fs.writeFileSync(dest, arr);
            transferred++;
          } catch (e) {
            errors.push(`${job.key}: ${String(e)}`);
          }
        }
      });
      await Promise.all(workers);
    }

    const rec = appendSyncHistory({
      kind: direction === "push" ? "r2_push" : "r2_pull",
      target: `${bucket}${prefix ? "/" + prefix : ""}`,
      status: errors.length ? "error" : "ok",
      summary: `${direction === "push" ? "上传" : "拉取"} ${transferred} 个，跳过未变更 ${skipped} 个，失败 ${errors.length} 个`,
      detail: { local_dir: localDir, errors: errors.slice(0, 10) },
      duration_ms: Date.now() - t0,
    });

    return c.json({
      ok: errors.length === 0,
      error: errors.length ? `部分文件同步失败（${errors.length} 个）：${errors.slice(0, 3).join("；")}${errors.length > 3 ? " …" : ""}` : undefined,
      transferred,
      skipped,
      errors: errors.slice(0, 10),
      record: rec,
    });
  });

  /* ---- D1 One-Click Restore from Local Backup JSON ---- */
  app.post("/api/d1/:id/restore", async (c) => {
    const t0 = Date.now();
    const dbId = c.req.param("id");
    const body = await c.req
      .json<{ filename?: string; tables?: string[]; mode?: string }>()
      .catch((): { filename?: string; tables?: string[]; mode?: string } => ({}));
    const file = path.basename(String(body.filename || ""));
    const full = path.join(BACKUP_DIR, file);
    if (!file || !fs.existsSync(full)) return c.json({ ok: false, error: "找不到备份文件" }, 404);
    if (body.mode !== undefined && body.mode !== "merge" && body.mode !== "replace") {
      return c.json({ ok: false, error: `未知的恢复模式：${body.mode}（支持 merge / replace）` }, 400);
    }
    const mode = body.mode === "replace" ? "replace" : "merge";

    const snap = JSON.parse(fs.readFileSync(full, "utf-8")) as {
      tables?: Record<string, Array<Record<string, unknown>>>;
    };
    const allTables = snap.tables || {};
    const targetTables = Array.isArray(body.tables) && body.tables.length
      ? body.tables.filter((t) => t in allTables)
      : Object.keys(allTables);

    // 语句构造见 buildRestoreStatements：merge=upsert；replace=先清空表再写入。
    const statements = buildRestoreStatements(allTables, targetTables, mode);
    let restoredRows = 0;
    const restoredByTable: Record<string, number> = {};
    for (const t of targetTables) restoredByTable[t] = 0;
    let failure: string | null = null;

    for (const stmt of statements) {
      if (failure) break;
      try {
        await cfFetch(`/accounts/{account_id}/d1/database/${encodeURIComponent(dbId)}/query`, {
          method: "POST",
          body: JSON.stringify({ sql: stmt.sql, params: stmt.params }),
        });
        if (stmt.rows) {
          restoredRows += stmt.rows;
          if (stmt.table in restoredByTable) restoredByTable[stmt.table] += stmt.rows;
        }
      } catch (e) {
        failure = `语句执行失败（${stmt.sql.slice(0, 60)}…）：${(e as Error).message}`;
      }
    }

    const rec = appendSyncHistory({
      kind: "d1_restore",
      target: dbId,
      status: failure ? "error" : "ok",
      summary: failure
        ? `从 ${file} 恢复中断（${mode} 模式）：已写入 ${restoredRows} 行 — ${failure}`
        : `从 ${file} 恢复 ${restoredRows} 行（${mode} 模式，${targetTables.length} 张表）`,
      detail: { filename: file, mode, restoredByTable },
      duration_ms: Date.now() - t0,
    });
    if (failure) return c.json({ ok: false, error: failure, restored_rows: restoredRows, tables: restoredByTable, record: rec }, 500);
    return c.json({ ok: true, mode, restored_rows: restoredRows, tables: restoredByTable, record: rec });
  });

  /* ---- D1 Time Travel ---- */
  app.get("/api/d1/:id/bookmark", async (c) => {
    const id = encodeURIComponent(c.req.param("id"));
    const ts = new URL(c.req.url).searchParams.get("timestamp") || "";
    const qs = ts ? `?timestamp=${encodeURIComponent(ts)}` : "";
    const res = await cfFetch<Record<string, unknown>>(
      `/accounts/{account_id}/d1/database/${id}/time_travel/bookmark${qs}`
    );
    return c.json({ ok: true, bookmark: res });
  });

  app.post("/api/d1/:id/time-travel", async (c) => {
    const t0 = Date.now();
    const id = c.req.param("id");
    const body = await c.req
      .json<{ bookmark?: string; timestamp?: string }>()
      .catch((): { bookmark?: string; timestamp?: string } => ({}));
    const qs = new URLSearchParams();
    if (body.bookmark) qs.set("bookmark", body.bookmark);
    else if (body.timestamp) qs.set("timestamp", body.timestamp);
    else return c.json({ ok: false, error: "需要提供 bookmark 或 timestamp" }, 400);

    const res = await cfFetch<Record<string, unknown>>(
      `/accounts/{account_id}/d1/database/${encodeURIComponent(id)}/time_travel/restore?${qs.toString()}`,
      { method: "POST" }
    );
    const rec = appendSyncHistory({
      kind: "d1_timetravel",
      target: id,
      status: "ok",
      summary: `Time Travel 恢复至 ${body.bookmark || body.timestamp}`,
      detail: res,
      duration_ms: Date.now() - t0,
    });
    return c.json({ ok: true, result: res, record: rec });
  });
}
