import { NiceProError, type BoundStatement } from "@nicepro/core";
import { escapeLikePattern, type PluginHandler, type PluginServices } from "@nicepro/query";

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function pFor(services: PluginServices) {
  return (i: number) => (services.dialect === "postgres" ? `$${i}` : "?");
}

function jsonExpr(services: PluginServices, idx: number): string {
  const ph = services.dialect === "postgres" ? `$${idx}` : "?";
  return services.dialect === "postgres" ? `CAST(${ph} AS jsonb)` : ph;
}

function parseJsonValue<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === "string") {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return val as T;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * HamsterNest item creation plugin:
 * - Preserves source, source_url, source_person, legacy published_at wall-time, unknown meta & meta.crypt
 * - Deduplicates by content_hash unless `force: true` (returns 409 CONFLICT with `duplicate_of`)
 */
export const createItemHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const content = typeof body.content === "string" ? body.content : "";
  const title = typeof body.title === "string" ? body.title : "";
  const force = body.force === true;
  const contentHash = content ? await sha256Hex(content.trim()) : "";
  const p = pFor(services);

  if (contentHash && !force) {
    const dup = await services.sql.execute<{ id: string; title: string }>(
      {
        sql: `SELECT id, title FROM items WHERE content_hash = ${p(1)} AND deleted_at IS NULL LIMIT 1`,
        params: [{ type: "text", value: contentHash }],
        operationId: "item.create.dedup",
        readOnly: true,
      },
      ctx,
    );
    if (dup.rows.length > 0) {
      throw new NiceProError({
        code: "CONFLICT",
        message: "Duplicate item content",
        details: { duplicate_of: dup.rows[0]!.id, title: dup.rows[0]!.title },
      });
    }
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const tags = Array.isArray(body.tags) ? body.tags : [];
  const meta = body.meta && typeof body.meta === "object" ? body.meta : {};

  const stmt: BoundStatement = {
    sql: `INSERT INTO items (id, type, title, content, content_hash, tags, note, meta, starred, use_count, source, source_url, source_person, published_at, created_at, updated_at, deleted_at, np_revision)
          VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, ${jsonExpr(services, 6)}, ${p(7)}, ${jsonExpr(services, 8)}, ${p(9)}, 0, ${p(10)}, ${p(11)}, ${p(12)}, ${p(13)}, ${p(14)}, ${p(15)}, NULL, 1)`,
    params: [
      { type: "id", value: id },
      { type: "text", value: typeof body.type === "string" ? body.type : "link" },
      { type: "text", value: title },
      { type: "text", value: content },
      { type: "text", value: contentHash },
      { type: "json", value: tags },
      { type: "text", value: typeof body.note === "string" ? body.note : "" },
      { type: "json", value: meta },
      { type: "boolean", value: body.starred === true },
      { type: "text", value: typeof body.source === "string" ? body.source : "web" },
      { type: "text", value: typeof body.source_url === "string" ? body.source_url : "" },
      { type: "text", value: typeof body.source_person === "string" ? body.source_person : "" },
      { type: "local_datetime", value: typeof body.published_at === "string" ? body.published_at : "" },
      { type: "instant", value: now },
      { type: "instant", value: now },
    ],
    operationId: "item.create",
    readOnly: false,
  };

  await services.sql.execute(stmt, ctx);
  return {
    status: 201,
    etag: '"1"',
    data: {
      item: {
        id,
        type: typeof body.type === "string" ? body.type : "link",
        title,
        content,
        content_hash: contentHash,
        tags,
        note: typeof body.note === "string" ? body.note : "",
        meta,
        starred: body.starred === true,
        use_count: 0,
        source: typeof body.source === "string" ? body.source : "web",
        source_url: typeof body.source_url === "string" ? body.source_url : "",
        source_person: typeof body.source_person === "string" ? body.source_person : "",
        published_at: typeof body.published_at === "string" ? body.published_at : "",
        created_at: now,
        updated_at: now,
        deleted_at: null,
        np_revision: 1,
      },
    },
  };
};

async function runInboxPromotion(
  entryId: string,
  target: "items" | "tasks",
  ctx: Parameters<PluginHandler>[1],
  services: PluginServices,
) {
  const p = pFor(services);
  const entryRes = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, type, title, content, tags, note, meta, source FROM inbox WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: entryId }],
      operationId: "inbox.triage.read",
      readOnly: true,
    },
    ctx,
  );
  if (entryRes.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Inbox entry "${entryId}" not found` });
  }
  const entry = entryRes.rows[0]!;
  const newId = crypto.randomUUID();
  const now = new Date().toISOString();
  const tagsVal = parseJsonValue(entry.tags, []);
  const metaVal = parseJsonValue(entry.meta, {});

  const insertStmt: BoundStatement =
    target === "tasks"
      ? {
          sql: `INSERT INTO tasks (id, title, content, status, tags, meta, created_at, updated_at, deleted_at, np_revision) VALUES (${p(1)}, ${p(2)}, ${p(3)}, 'todo', ${jsonExpr(services, 4)}, ${jsonExpr(services, 5)}, ${p(6)}, ${p(7)}, NULL, 1)`,
          params: [
            { type: "id", value: newId },
            { type: "text", value: String(entry.title ?? "") },
            { type: "text", value: String(entry.content ?? "") },
            { type: "json", value: tagsVal },
            { type: "json", value: metaVal },
            { type: "instant", value: now },
            { type: "instant", value: now },
          ],
          operationId: "inbox.triage.insertTask",
          readOnly: false,
        }
      : {
          sql: `INSERT INTO items (id, type, title, content, content_hash, tags, note, meta, starred, use_count, source, source_url, source_person, published_at, created_at, updated_at, deleted_at, np_revision) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, '', ${jsonExpr(services, 5)}, ${p(6)}, ${jsonExpr(services, 7)}, ${p(8)}, 0, ${p(9)}, '', '', '', ${p(10)}, ${p(11)}, NULL, 1)`,
          params: [
            { type: "id", value: newId },
            { type: "text", value: String(entry.type ?? "note") },
            { type: "text", value: String(entry.title ?? "") },
            { type: "text", value: String(entry.content ?? "") },
            { type: "json", value: tagsVal },
            { type: "text", value: String(entry.note ?? "") },
            { type: "json", value: metaVal },
            { type: "boolean", value: false },
            { type: "text", value: String(entry.source ?? "web") },
            { type: "instant", value: now },
            { type: "instant", value: now },
          ],
          operationId: "inbox.triage.insertItem",
          readOnly: false,
        };

  const markDeletedStmt: BoundStatement = {
    sql: `UPDATE inbox SET deleted_at = ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND deleted_at IS NULL`,
    params: [
      { type: "instant", value: now },
      { type: "instant", value: now },
      { type: "id", value: entryId },
    ],
    operationId: "inbox.triage.archiveInbox",
    readOnly: false,
  };

  await services.sql.atomicBatch([insertStmt, markDeletedStmt], ctx);
  return { triaged: true, target, newId, sourceInboxId: entryId };
}

export const triageHandler: PluginHandler = async (req, ctx, services) => {
  const entryId = req.params?.id;
  if (!entryId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing inbox entry id" });
  const body = (req.body ?? {}) as { target?: string };
  const target = body.target === "tasks" ? "tasks" : "items";
  const data = await runInboxPromotion(entryId, target, ctx, services);
  return { status: 200, data };
};

export const inboxFileHandler: PluginHandler = async (req, ctx, services) => {
  const entryId = req.params?.id;
  if (!entryId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing inbox entry id" });
  const data = await runInboxPromotion(entryId, "items", ctx, services);
  return { status: 200, data: { ...data, filed: true } };
};

export const inboxToTaskHandler: PluginHandler = async (req, ctx, services) => {
  const entryId = req.params?.id;
  if (!entryId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing inbox entry id" });
  const data = await runInboxPromotion(entryId, "tasks", ctx, services);
  return { status: 200, data: { ...data, converted: true } };
};

function extractIds(body: unknown): string[] {
  const b = (body ?? {}) as { ids?: unknown };
  if (!Array.isArray(b.ids) || b.ids.length === 0) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "ids must be a non-empty string array" });
  }
  const ids = b.ids.filter((x): x is string => typeof x === "string" && x.length > 0);
  if (ids.length === 0) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "ids must contain valid strings" });
  }
  return ids;
}

export const itemsBulkDeleteHandler: PluginHandler = async (req, ctx, services) => {
  const ids = extractIds(req.body);
  const p = pFor(services);
  const now = new Date().toISOString();
  const stmts: BoundStatement[] = ids.map((id) => ({
    sql: `UPDATE items SET deleted_at = ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND deleted_at IS NULL`,
    params: [
      { type: "instant", value: now },
      { type: "instant", value: now },
      { type: "id", value: id },
    ],
    operationId: "item.bulkDelete",
    readOnly: false,
  }));
  const results = await services.sql.atomicBatch(stmts, ctx);
  const deleted = results.reduce((sum, r) => sum + r.affectedRows, 0);
  return { status: 200, data: { deleted, requested: ids.length } };
};

export const itemsPurgeManyHandler: PluginHandler = async (req, ctx, services) => {
  const ids = extractIds(req.body);
  const p = pFor(services);
  const stmts: BoundStatement[] = ids.map((id) => ({
    sql: `DELETE FROM items WHERE id = ${p(1)} AND deleted_at IS NOT NULL`,
    params: [{ type: "id", value: id }],
    operationId: "item.purgeMany",
    readOnly: false,
  }));
  const results = await services.sql.atomicBatch(stmts, ctx);
  const purged = results.reduce((sum, r) => sum + r.affectedRows, 0);
  return { status: 200, data: { purged, requested: ids.length } };
};

export const inboxDeleteManyHandler: PluginHandler = async (req, ctx, services) => {
  const ids = extractIds(req.body);
  const p = pFor(services);
  const now = new Date().toISOString();
  const stmts: BoundStatement[] = ids.map((id) => ({
    sql: `UPDATE inbox SET deleted_at = ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND deleted_at IS NULL`,
    params: [
      { type: "instant", value: now },
      { type: "instant", value: now },
      { type: "id", value: id },
    ],
    operationId: "inbox.deleteMany",
    readOnly: false,
  }));
  const results = await services.sql.atomicBatch(stmts, ctx);
  const deleted = results.reduce((sum, r) => sum + r.affectedRows, 0);
  return { status: 200, data: { deleted, requested: ids.length } };
};

export const tasksClearDoneHandler: PluginHandler = async (_req, ctx, services) => {
  const p = pFor(services);
  const now = new Date().toISOString();
  const res = await services.sql.execute(
    {
      sql: `UPDATE tasks SET deleted_at = ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE status = 'done' AND deleted_at IS NULL`,
      params: [
        { type: "instant", value: now },
        { type: "instant", value: now },
      ],
      operationId: "task.clearDone",
      readOnly: false,
    },
    ctx,
  );
  return { status: 200, data: { cleared: res.affectedRows } };
};

export const itemAnnotationsListHandler: PluginHandler = async (req, ctx, services) => {
  const itemId = req.params?.id;
  if (!itemId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing item_id" });
  const p = pFor(services);
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, item_id, quote, note, anchor, created_at, updated_at, deleted_at, np_revision FROM annotations WHERE item_id = ${p(1)} AND deleted_at IS NULL ORDER BY created_at ASC`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.annotations.list",
      readOnly: true,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      annotations: res.rows.map((r) => ({ ...r, anchor: parseJsonValue(r.anchor, {}) })),
    },
  };
};

export const itemAnnotationsCreateHandler: PluginHandler = async (req, ctx, services) => {
  const itemId = req.params?.id;
  if (!itemId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing item_id" });
  const p = pFor(services);
  const exists = await services.sql.execute<{ id: string }>(
    {
      sql: `SELECT id FROM items WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.annotations.checkItem",
      readOnly: true,
    },
    ctx,
  );
  if (exists.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Item "${itemId}" not found` });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const anchor = body.anchor && typeof body.anchor === "object" ? body.anchor : {};
  await services.sql.execute(
    {
      sql: `INSERT INTO annotations (id, item_id, quote, note, anchor, created_at, updated_at, deleted_at, np_revision) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${jsonExpr(services, 5)}, ${p(6)}, ${p(7)}, NULL, 1)`,
      params: [
        { type: "id", value: id },
        { type: "id", value: itemId },
        { type: "text", value: typeof body.quote === "string" ? body.quote : "" },
        { type: "text", value: typeof body.note === "string" ? body.note : "" },
        { type: "json", value: anchor },
        { type: "instant", value: now },
        { type: "instant", value: now },
      ],
      operationId: "item.annotations.create",
      readOnly: false,
    },
    ctx,
  );
  return {
    status: 201,
    etag: '"1"',
    data: {
      annotation: {
        id,
        item_id: itemId,
        quote: typeof body.quote === "string" ? body.quote : "",
        note: typeof body.note === "string" ? body.note : "",
        anchor,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        np_revision: 1,
      },
    },
  };
};

export const itemSnapshotGetHandler: PluginHandler = async (req, ctx, services) => {
  const itemId = req.params?.id;
  if (!itemId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing item_id" });
  const p = pFor(services);
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, item_id, kind, content, content_type, source_url, created_at, updated_at FROM item_snapshots WHERE item_id = ${p(1)} AND kind = 'snapshot' ORDER BY updated_at DESC LIMIT 1`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.snapshot.get",
      readOnly: true,
    },
    ctx,
  );
  if (res.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Snapshot for item "${itemId}" not found` });
  }
  return { status: 200, data: { snapshot: res.rows[0] } };
};

export const itemSnapshotSaveHandler: PluginHandler = async (req, ctx, services) => {
  const itemId = req.params?.id;
  if (!itemId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing item_id" });
  const p = pFor(services);
  const itemRes = await services.sql.execute<{ id: string; content: string; source_url: string }>(
    {
      sql: `SELECT id, content, source_url FROM items WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.snapshot.checkItem",
      readOnly: true,
    },
    ctx,
  );
  if (itemRes.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Item "${itemId}" not found` });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const content = typeof body.content === "string" ? body.content : itemRes.rows[0]!.content;
  const contentType = typeof body.content_type === "string" ? body.content_type : "text/html";
  const sourceUrl = typeof body.source_url === "string" ? body.source_url : itemRes.rows[0]!.source_url;
  await services.sql.execute(
    {
      sql: `INSERT INTO item_snapshots (id, item_id, kind, content, content_type, source_url, created_at, updated_at) VALUES (${p(1)}, ${p(2)}, 'snapshot', ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)})`,
      params: [
        { type: "id", value: id },
        { type: "id", value: itemId },
        { type: "text", value: content },
        { type: "text", value: contentType },
        { type: "text", value: sourceUrl },
        { type: "instant", value: now },
        { type: "instant", value: now },
      ],
      operationId: "item.snapshot.save",
      readOnly: false,
    },
    ctx,
  );
  return {
    status: 201,
    data: { snapshot: { id, item_id: itemId, kind: "snapshot", content, content_type: contentType, source_url: sourceUrl, created_at: now, updated_at: now } },
  };
};

export const searchHandler: PluginHandler = async (req, ctx, services) => {
  const q = (req.query?.q ?? "").trim();
  const zone = (req.query?.zone ?? "all").trim().toLowerCase();
  const limit = Math.min(Math.max(Number(req.query?.limit ?? 20) || 20, 1), 100);
  const p = pFor(services);
  if (!q) {
    return { status: 200, data: { query: "", zone, total: 0, items: [], inbox: [], tasks: [] } };
  }
  const pattern = `%${escapeLikePattern(q.toLowerCase())}%`;

  let items: Record<string, unknown>[] = [];
  let inbox: Record<string, unknown>[] = [];
  let tasks: Record<string, unknown>[] = [];

  if (zone === "all" || zone === "items") {
    const res = await services.sql.execute<Record<string, unknown>>(
      {
        sql: `SELECT id, type, title, content, tags, note, source_url, created_at, updated_at FROM items WHERE deleted_at IS NULL AND (LOWER(title) LIKE ${p(1)} ESCAPE '\\' OR LOWER(content) LIKE ${p(2)} ESCAPE '\\' OR LOWER(note) LIKE ${p(3)} ESCAPE '\\' OR LOWER(source_url) LIKE ${p(4)} ESCAPE '\\' OR LOWER(CAST(tags AS TEXT)) LIKE ${p(5)} ESCAPE '\\') ORDER BY updated_at DESC LIMIT ${p(6)}`,
        params: [
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "int32", value: limit },
        ],
        operationId: "search.items",
        readOnly: true,
      },
      ctx,
    );
    items = res.rows.map((r) => ({ ...r, tags: parseJsonValue(r.tags, []) }));
  }

  if (zone === "all" || zone === "inbox") {
    const res = await services.sql.execute<Record<string, unknown>>(
      {
        sql: `SELECT id, type, title, content, tags, note, source, created_at, updated_at FROM inbox WHERE deleted_at IS NULL AND (LOWER(title) LIKE ${p(1)} ESCAPE '\\' OR LOWER(content) LIKE ${p(2)} ESCAPE '\\' OR LOWER(note) LIKE ${p(3)} ESCAPE '\\' OR LOWER(CAST(tags AS TEXT)) LIKE ${p(4)} ESCAPE '\\') ORDER BY updated_at DESC LIMIT ${p(5)}`,
        params: [
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "int32", value: limit },
        ],
        operationId: "search.inbox",
        readOnly: true,
      },
      ctx,
    );
    inbox = res.rows.map((r) => ({ ...r, tags: parseJsonValue(r.tags, []) }));
  }

  if (zone === "all" || zone === "tasks") {
    const res = await services.sql.execute<Record<string, unknown>>(
      {
        sql: `SELECT id, title, content, status, tags, created_at, updated_at FROM tasks WHERE deleted_at IS NULL AND (LOWER(title) LIKE ${p(1)} ESCAPE '\\' OR LOWER(content) LIKE ${p(2)} ESCAPE '\\' OR LOWER(CAST(tags AS TEXT)) LIKE ${p(3)} ESCAPE '\\') ORDER BY updated_at DESC LIMIT ${p(4)}`,
        params: [
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "text", value: pattern },
          { type: "int32", value: limit },
        ],
        operationId: "search.tasks",
        readOnly: true,
      },
      ctx,
    );
    tasks = res.rows.map((r) => ({ ...r, tags: parseJsonValue(r.tags, []) }));
  }

  return {
    status: 200,
    data: {
      query: q,
      zone,
      total: items.length + inbox.length + tasks.length,
      items,
      inbox,
      tasks,
    },
  };
};

export const randomItemHandler: PluginHandler = async (req, ctx, services) => {
  const limit = Math.min(Math.max(Number(req.query?.limit ?? 1) || 1, 1), 20);
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, type, title, content, tags, note, source_url, created_at FROM items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 200`,
      params: [],
      operationId: "item.random",
      readOnly: true,
    },
    ctx,
  );
  const pool = [...res.rows];
  const picked: Record<string, unknown>[] = [];
  while (pool.length > 0 && picked.length < limit) {
    const idx = Math.floor(Math.random() * pool.length);
    const row = pool.splice(idx, 1)[0]!;
    picked.push({ ...row, tags: parseJsonValue(row.tags, []) });
  }
  return { status: 200, data: { items: picked, item: picked[0] ?? null } };
};

export const graphHandler: PluginHandler = async (_req, ctx, services) => {
  const res = await services.sql.execute<{ id: string; title: string; tags: unknown }>(
    {
      sql: `SELECT id, title, tags FROM items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 200`,
      params: [],
      operationId: "graph.read",
      readOnly: true,
    },
    ctx,
  );
  const nodes = res.rows.map((r) => ({ id: r.id, title: r.title, tags: parseJsonValue<string[]>(r.tags, []) }));
  const edges: Array<{ source: string; target: string; sharedTag: string }> = [];
  const byTag = new Map<string, string[]>();
  for (const n of nodes) {
    for (const tag of n.tags) {
      const list = byTag.get(tag) ?? [];
      for (const prev of list) {
        edges.push({ source: prev, target: n.id, sharedTag: tag });
      }
      list.push(n.id);
      byTag.set(tag, list);
    }
  }
  return { status: 200, data: { nodes, edges } };
};

export const linkSuggestHandler: PluginHandler = async (req, ctx, services) => {
  const q = (req.query?.q ?? "").trim();
  const p = pFor(services);
  const pattern = `%${escapeLikePattern(q)}%`;
  const res = await services.sql.execute<{ id: string; title: string; source_url: string }>(
    {
      sql: q
        ? `SELECT id, title, source_url FROM items WHERE deleted_at IS NULL AND (title LIKE ${p(1)} ESCAPE '\\' OR source_url LIKE ${p(2)} ESCAPE '\\') ORDER BY use_count DESC, updated_at DESC LIMIT 10`
        : `SELECT id, title, source_url FROM items WHERE deleted_at IS NULL ORDER BY use_count DESC, updated_at DESC LIMIT 10`,
      params: q
        ? [
            { type: "text", value: pattern },
            { type: "text", value: pattern },
          ]
        : [],
      operationId: "link.suggest",
      readOnly: true,
    },
    ctx,
  );
  return { status: 200, data: { suggestions: res.rows } };
};

export const feedJsonHandler: PluginHandler = async (_req, ctx, services) => {
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: "SELECT id, title, content, source_url, published_at, created_at FROM items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20",
      params: [],
      operationId: "feed.json",
      readOnly: true,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      version: "https://jsonfeed.org/version/1.1",
      title: "HamsterNest Feed",
      items: res.rows.map((r) => ({
        id: r.id,
        title: r.title,
        content_text: r.content,
        url: r.source_url || undefined,
        date_published: r.published_at || r.created_at,
      })),
    },
  };
};

export const feedXmlHandler: PluginHandler = async (_req, ctx, services) => {
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: "SELECT id, title, content, source_url, published_at, created_at FROM items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20",
      params: [],
      operationId: "feed.xml",
      readOnly: true,
    },
    ctx,
  );
  const itemsXml = res.rows
    .map(
      (r) =>
        `  <item><guid>${escapeXml(String(r.id ?? ""))}</guid><title>${escapeXml(String(r.title ?? ""))}</title><description>${escapeXml(String(r.content ?? ""))}</description>${r.source_url ? `<link>${escapeXml(String(r.source_url))}</link>` : ""}<pubDate>${escapeXml(String(r.published_at || r.created_at || ""))}</pubDate></item>`,
    )
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>HamsterNest Feed</title>\n${itemsXml}\n</channel></rss>`;
  return {
    status: 200,
    contentType: "application/rss+xml; charset=utf-8",
    data: xml,
  };
};

const TRASH_ZONE_TABLES: Readonly<Record<string, string>> = {
  items: "items",
  inbox: "inbox",
  tasks: "tasks",
  annotations: "annotations",
  clipboard: "clipboard",
};

export const trashZonesListHandler: PluginHandler = async (_req, ctx, services) => {
  const zones: Record<string, number> = {};
  for (const [zone, table] of Object.entries(TRASH_ZONE_TABLES)) {
    const res = await services.sql.execute<{ cnt: number | string }>(
      {
        sql: `SELECT COUNT(*) AS cnt FROM ${table} WHERE deleted_at IS NOT NULL`,
        params: [],
        operationId: `trash.count.${zone}`,
        readOnly: true,
      },
      ctx,
    );
    zones[zone] = Number(res.rows[0]?.cnt ?? 0);
  }
  return { status: 200, data: { zones } };
};

export const trashZonePurgeHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as { zone?: string };
  const table = body.zone ? TRASH_ZONE_TABLES[body.zone] : undefined;
  if (!table) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: `Invalid trash zone "${String(body.zone)}"` });
  }
  const res = await services.sql.execute(
    {
      sql: `DELETE FROM ${table} WHERE deleted_at IS NOT NULL`,
      params: [],
      operationId: `trash.purge.${body.zone}`,
      readOnly: false,
    },
    ctx,
  );
  return { status: 200, data: { zone: body.zone, purged: res.affectedRows } };
};

export const trashZonesPurgeManyHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as { zones?: unknown };
  const requested = Array.isArray(body.zones) && body.zones.length > 0
    ? body.zones.filter((z): z is string => typeof z === "string" && z in TRASH_ZONE_TABLES)
    : Object.keys(TRASH_ZONE_TABLES);
  if (requested.length === 0) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "No valid trash zones specified" });
  }
  const stmts: BoundStatement[] = requested.map((z) => ({
    sql: `DELETE FROM ${TRASH_ZONE_TABLES[z]!} WHERE deleted_at IS NOT NULL`,
    params: [],
    operationId: `trash.purgeMany.${z}`,
    readOnly: false,
  }));
  const results = await services.sql.atomicBatch(stmts, ctx);
  const purgedByZone: Record<string, number> = {};
  requested.forEach((z, idx) => {
    purgedByZone[z] = results[idx]?.affectedRows ?? 0;
  });
  return { status: 200, data: { purgedByZone } };
};

async function readSetting(key: string, ctx: Parameters<PluginHandler>[1], services: PluginServices): Promise<Record<string, unknown>> {
  const p = pFor(services);
  const res = await services.sql.execute<{ value: unknown }>(
    {
      sql: `SELECT value FROM kv_settings WHERE key = ${p(1)}`,
      params: [{ type: "text", value: key }],
      operationId: `settings.get.${key}`,
      readOnly: true,
    },
    ctx,
  );
  if (res.rows.length === 0) return {};
  return parseJsonValue<Record<string, unknown>>(res.rows[0]!.value, {});
}

async function writeSetting(
  key: string,
  value: Record<string, unknown>,
  ctx: Parameters<PluginHandler>[1],
  services: PluginServices,
): Promise<void> {
  const p = pFor(services);
  const now = new Date().toISOString();
  await services.sql.execute(
    {
      sql: `INSERT INTO kv_settings (key, value, updated_at) VALUES (${p(1)}, ${jsonExpr(services, 2)}, ${p(3)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      params: [
        { type: "text", value: key },
        { type: "json", value },
        { type: "instant", value: now },
      ],
      operationId: `settings.put.${key}`,
      readOnly: false,
    },
    ctx,
  );
}

export const prefsGetHandler: PluginHandler = async (_req, ctx, services) => {
  const prefs = await readSetting("prefs", ctx, services);
  return { status: 200, data: { prefs } };
};

export const prefsPutHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const existing = await readSetting("prefs", ctx, services);
  const merged = { ...existing, ...body };
  await writeSetting("prefs", merged, ctx, services);
  return { status: 200, data: { prefs: merged } };
};

export const aiConfigHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  // Never store raw apiKey; only store provider, model, baseUrl, secretRef, enabled
  const safeConfig = {
    enabled: body.enabled !== false,
    provider: typeof body.provider === "string" ? body.provider : "openai-compatible",
    model: typeof body.model === "string" ? body.model : "",
    baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : "",
    secretRef: typeof body.secretRef === "string" ? body.secretRef : "",
    configured: Boolean(body.model || body.secretRef),
  };
  await writeSetting("ai.config", safeConfig, ctx, services);
  return { status: 200, data: { ai: safeConfig } };
};

export const aiStatusHandler: PluginHandler = async (_req, ctx, services) => {
  const ai = await readSetting("ai.config", ctx, services);
  return {
    status: 200,
    data: {
      configured: Boolean(ai.configured),
      enabled: ai.enabled === true,
      provider: ai.provider ?? null,
      model: ai.model ?? null,
    },
  };
};

export const healthCheckHandler: PluginHandler = async (_req, ctx, services) => {
  const desc = await services.sql.describe();
  const res = await services.sql.execute<{ ok: number }>(
    { sql: "SELECT 1 AS ok", params: [], operationId: "health.check", readOnly: true },
    ctx,
  );
  return {
    status: 200,
    data: {
      ok: res.rows.length > 0,
      provider: desc.provider,
      transport: desc.transport,
      datasetId: desc.datasetId,
    },
  };
};

export const whoamiHandler: PluginHandler = async (_req, ctx) => {
  return {
    status: 200,
    data: {
      id: ctx.principal.id,
      scopes: ctx.principal.scopes,
      appId: ctx.appId,
      profileId: ctx.profileId,
      profileRevision: ctx.profileRevision,
    },
  };
};
