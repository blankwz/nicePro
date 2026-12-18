import type { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { cfFetch, cfRawFetch } from "./cf.js";
import {
  BACKUP_DIR,
  appendSyncHistory,
  loadSqlHistory,
  saveSqlHistory,
} from "./store.js";
import { encodeR2Key } from "./sync.js";

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

async function d1Query<T = Record<string, unknown>>(
  dbId: string,
  sql: string,
  params: unknown[] = []
): Promise<{ results: T[]; meta: Record<string, unknown> }> {
  const res = await cfFetch<Array<{ results?: T[]; meta?: Record<string, unknown> }>>(
    `/accounts/{account_id}/d1/database/${encodeURIComponent(dbId)}/query`,
    {
      method: "POST",
      body: JSON.stringify({ sql, params }),
    }
  );
  return {
    results: res?.[0]?.results || [],
    meta: res?.[0]?.meta || {},
  };
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const escCell = (v: unknown) => {
    const s = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map(escCell).join(","), ...rows.map((r) => cols.map((c) => escCell(r[c])).join(","))].join("\r\n");
}

export function registerDataRoutes(app: Hono): void {
  app.get("/api/d1", async (c) => {
    const dbs = await cfFetch<Array<Record<string, unknown>>>(
      "/accounts/{account_id}/d1/database?per_page=50"
    );
    return c.json({ ok: true, databases: Array.isArray(dbs) ? dbs : [] });
  });

  app.get("/api/d1/:id/tables", async (c) => {
    const dbId = c.req.param("id");
    const { results } = await d1Query<{ name: string; type: string }>(
      dbId,
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
    );
    // 并发查每张表的行数与主键列
    const enriched = await Promise.all(
      results.map(async (t) => {
        try {
          const [cntRes, infoRes] = await Promise.all([
            d1Query<{ c: number }>(dbId, `SELECT COUNT(*) AS c FROM ${quoteIdent(t.name)}`),
            d1Query<{ name: string; type: string; pk: number }>(
              dbId,
              `PRAGMA table_info(${quoteIdent(t.name)})`
            ),
          ]);
          const pkCol = infoRes.results.find((col) => col.pk === 1)?.name || infoRes.results[0]?.name || "";
          return {
            name: t.name,
            type: t.type,
            row_count: cntRes.results[0]?.c ?? 0,
            pk: pkCol,
            columns: infoRes.results,
          };
        } catch {
          return { name: t.name, type: t.type, row_count: -1, pk: "", columns: [] };
        }
      })
    );
    return c.json({ ok: true, tables: enriched });
  });

  app.get("/api/d1/:id/table/:table/rows", async (c) => {
    const dbId = c.req.param("id");
    const table = c.req.param("table");
    const sp = new URL(c.req.url).searchParams;
    const page = Math.max(1, Number(sp.get("page") || "1") || 1);
    const limit = Math.max(1, Math.min(200, Number(sp.get("limit") || "50") || 50));
    const search = (sp.get("search") || "").trim();
    const sort = (sp.get("sort") || "").trim();
    const dir = (sp.get("dir") || "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";

    const info = await d1Query<{ name: string; type: string; pk: number }>(
      dbId,
      `PRAGMA table_info(${quoteIdent(table)})`
    );
    const colNames = info.results.map((x) => x.name);
    if (!colNames.length) return c.json({ ok: false, error: "表不存在或无列" }, 404);
    const pk = info.results.find((x) => x.pk === 1)?.name || colNames[0];

    let whereSql = "";
    const params: unknown[] = [];
    if (search) {
      const clauses = colNames.map((col) => `CAST(${quoteIdent(col)} AS TEXT) LIKE ?`);
      whereSql = `WHERE (${clauses.join(" OR ")})`;
      const pat = `%${search}%`;
      for (let i = 0; i < colNames.length; i++) params.push(pat);
    }

    const orderCol = sort && colNames.includes(sort) ? sort : pk;
    const offset = (page - 1) * limit;

    const [cntRes, rowsRes] = await Promise.all([
      d1Query<{ c: number }>(
        dbId,
        `SELECT COUNT(*) AS c FROM ${quoteIdent(table)} ${whereSql}`,
        params
      ),
      d1Query(
        dbId,
        `SELECT * FROM ${quoteIdent(table)} ${whereSql} ORDER BY ${quoteIdent(orderCol)} ${dir} LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      ),
    ]);

    return c.json({
      ok: true,
      table,
      pk,
      columns: info.results,
      total: cntRes.results[0]?.c ?? 0,
      page,
      limit,
      rows: rowsRes.results,
      meta: rowsRes.meta,
    });
  });

  app.put("/api/d1/:id/table/:table/row", async (c) => {
    const dbId = c.req.param("id");
    const table = c.req.param("table");
    const body = await c.req
      .json<{ pk_col?: string; pk_val?: unknown; updates?: Record<string, unknown> }>()
      .catch((): { pk_col?: string; pk_val?: unknown; updates?: Record<string, unknown> } => ({}));
    if (!body.pk_col || body.pk_val === undefined || !body.updates) {
      return c.json({ ok: false, error: "缺少 pk_col / pk_val / updates" }, 400);
    }
    const cols = Object.keys(body.updates).filter((k) => k !== body.pk_col);
    if (!cols.length) return c.json({ ok: false, error: "无可更新字段" }, 400);
    const setSql = cols.map((col) => `${quoteIdent(col)} = ?`).join(", ");
    const params = cols.map((col) => {
      const v = body.updates![col];
      if (v === undefined) return null;
      return typeof v === "object" && v !== null ? JSON.stringify(v) : v;
    });
    params.push(body.pk_val);
    const res = await d1Query(
      dbId,
      `UPDATE ${quoteIdent(table)} SET ${setSql} WHERE ${quoteIdent(body.pk_col)} = ?`,
      params
    );
    return c.json({ ok: true, meta: res.meta });
  });

  app.delete("/api/d1/:id/table/:table/row", async (c) => {
    const dbId = c.req.param("id");
    const table = c.req.param("table");
    const body = await c.req
      .json<{ pk_col?: string; pk_val?: unknown }>()
      .catch((): { pk_col?: string; pk_val?: unknown } => ({}));
    if (!body.pk_col || body.pk_val === undefined) {
      return c.json({ ok: false, error: "缺少 pk_col / pk_val" }, 400);
    }
    const res = await d1Query(
      dbId,
      `DELETE FROM ${quoteIdent(table)} WHERE ${quoteIdent(body.pk_col)} = ?`,
      [body.pk_val]
    );
    return c.json({ ok: true, meta: res.meta });
  });

  app.get("/api/d1/:id/table/:table/export", async (c) => {
    const dbId = c.req.param("id");
    const table = c.req.param("table");
    const format = (new URL(c.req.url).searchParams.get("format") || "json").toLowerCase();
    const { results } = await d1Query(dbId, `SELECT * FROM ${quoteIdent(table)} LIMIT 10000`);
    const safeName = table.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (format === "csv") {
      return new Response("\uFEFF" + toCsv(results), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeName}.csv"`,
        },
      });
    }
    return new Response(JSON.stringify(results, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeName}.json"`,
      },
    });
  });

  app.post("/api/d1/:id/query", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ sql?: string; params?: unknown[]; save?: boolean }>()
      .catch((): { sql?: string; params?: unknown[]; save?: boolean } => ({}));
    const sql = String(body.sql || "").trim();
    if (!sql) return c.json({ ok: false, error: "SQL 不能为空" }, 400);

    const res = await d1Query(id, sql, Array.isArray(body.params) ? body.params : []);
    if (body.save !== false) {
      const hist = loadSqlHistory().filter((h) => !(h.db_id === id && h.sql === sql));
      hist.unshift({
        id: Date.now().toString(36),
        db_id: id,
        sql,
        created_at: new Date().toISOString(),
      });
      saveSqlHistory(hist);
    }
    return c.json({ ok: true, result: res });
  });

  app.get("/api/sql/history", (c) => c.json({ ok: true, history: loadSqlHistory() }));

  app.post("/api/d1/:id/backup", async (c) => {
    const t0 = Date.now();
    const id = c.req.param("id");
    const body = await c.req
      .json<{ name?: string; r2_bucket?: string }>()
      .catch((): { name?: string; r2_bucket?: string } => ({}));

    const tblRes = await d1Query<{ name: string }>(
      id,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
    );
    const tableNames = tblRes.results.map((r) => r.name);
    const tables: Record<string, unknown[]> = {};
    const truncatedTables: string[] = [];
    const PAGE = 1000;
    const MAX_ROWS_PER_TABLE = 50_000;

    for (const t of tableNames) {
      const allRows: unknown[] = [];
      for (let offset = 0; offset < MAX_ROWS_PER_TABLE; offset += PAGE) {
        const qRes = await d1Query(
          id,
          `SELECT * FROM ${quoteIdent(t)} LIMIT ${PAGE} OFFSET ${offset}`
        );
        allRows.push(...qRes.results);
        if (qRes.results.length < PAGE) break;
      }
      tables[t] = allRows;
      // 超过上限被截断的表必须写进快照元数据，恢复者才知道备份不完整。
      if (allRows.length === MAX_ROWS_PER_TABLE) truncatedTables.push(t);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const label = (body.name || id).replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `d1-${label}-${stamp}.json`;
    const payload = JSON.stringify(
      {
        database_id: id,
        name: body.name || id,
        exported_at: new Date().toISOString(),
        complete: truncatedTables.length === 0,
        truncated_tables: truncatedTables,
        tables,
      },
      null,
      2
    );
    fs.writeFileSync(path.join(BACKUP_DIR, filename), payload, "utf-8");

    let r2Key = "";
    let r2Error = "";
    if (body.r2_bucket) {
      r2Key = `cf-cockpit-backups/${filename}`;
      const putResp = await cfRawFetch(
        `/accounts/{account_id}/r2/buckets/${encodeURIComponent(body.r2_bucket)}/objects/${encodeR2Key(r2Key)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: payload,
        }
      );
      if (!putResp.ok) {
        r2Error = `R2 上传失败 HTTP ${putResp.status}，备份仅保存在本地`;
        r2Key = "";
      }
    }

    const totalRows = Object.values(tables).reduce((acc, a) => acc + a.length, 0);
    const rec = appendSyncHistory({
      kind: "d1_backup",
      target: body.name || id,
      status: r2Error ? "error" : "ok",
      summary: `导出 ${tableNames.length} 张表共 ${totalRows} 行 → ${filename}${r2Key ? ` + R2(${body.r2_bucket})` : ""}${truncatedTables.length ? `（注意：${truncatedTables.join("、")} 超 5 万行被截断）` : ""}${r2Error ? `；${r2Error}` : ""}`,
      detail: { filename, r2_key: r2Key || null, truncated_tables: truncatedTables },
      duration_ms: Date.now() - t0,
    });

    return c.json({
      ok: !r2Error,
      error: r2Error || undefined,
      filename,
      download_url: `/api/backups/${encodeURIComponent(filename)}`,
      r2_key: r2Key || null,
      truncated_tables: truncatedTables,
      table_counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
      record: rec,
    });
  });

  app.get("/api/backups", (c) => {
    const files = fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const st = fs.statSync(path.join(BACKUP_DIR, f));
        return { name: f, size: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
    return c.json({ ok: true, files });
  });

  app.get("/api/backups/:file", (c) => {
    const file = path.basename(c.req.param("file"));
    const full = path.join(BACKUP_DIR, file);
    if (!fs.existsSync(full)) return c.json({ ok: false, error: "备份不存在" }, 404);
    return new Response(fs.readFileSync(full), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${file}"`,
      },
    });
  });
}
