import { NiceProError, type BoundStatement, type SqlProvider } from "@nicepro/core";
import { SqlOutboxEventStore, type PluginHandler, type PluginServices } from "@nicepro/query";
import { sha256Hex } from "./handlers-core.js";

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

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function generateTokenSecret(): string {
  const buf = new Uint8Array(24);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `hn_${hex}`;
}

export type LoginVerifier = (
  body: Record<string, unknown>,
) => Promise<{ readonly id: string; readonly scopes: readonly string[] } | null>;

/**
 * Creates a DB-backed token verifier that checks `api_tokens` (SHA-256 hash, non-revoked).
 */
export async function verifyStoredApiToken(
  provider: SqlProvider,
  dialect: "sqlite-family" | "postgres",
  rawToken: string,
): Promise<{ readonly id: string; readonly scopes: readonly string[] } | null> {
  const tokenHash = await sha256Hex(rawToken);
  const p1 = dialect === "postgres" ? "$1" : "?";
  const res = await provider.execute<{ id: string; scopes: unknown }>(
    {
      sql: `SELECT id, scopes FROM api_tokens WHERE token_hash = ${p1} AND revoked_at IS NULL LIMIT 1`,
      params: [{ type: "text", value: tokenHash }],
      operationId: "auth.verifyToken",
      readOnly: true,
    },
    {
      appId: "hamsternest",
      profileId: "auth",
      profileRevision: "rev-auth",
      requestId: crypto.randomUUID(),
      principal: { id: "system", scopes: ["admin"] },
      signal: new AbortController().signal,
    },
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0]!;
  return { id: `token:${row.id}`, scopes: parseJsonValue<string[]>(row.scopes, ["read"]) };
}

export function createLoginHandler(verifyLogin?: LoginVerifier): PluginHandler {
  return async (req, ctx, services) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!verifyLogin) {
      throw new NiceProError({
        code: "UNAUTHORIZED",
        message: "Login verifier is not configured on this instance",
      });
    }
    const principal = await verifyLogin(body);
    if (!principal) {
      throw new NiceProError({ code: "UNAUTHORIZED", message: "Invalid credentials" });
    }
    const rawToken = generateTokenSecret();
    const tokenHash = await sha256Hex(rawToken);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const p = pFor(services);
    await services.sql.execute(
      {
        sql: `INSERT INTO api_tokens (id, name, token_hash, token_prefix, scopes, created_at, revoked_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${jsonExpr(services, 5)}, ${p(6)}, NULL)`,
        params: [
          { type: "id", value: id },
          { type: "text", value: `session:${principal.id}` },
          { type: "text", value: tokenHash },
          { type: "text", value: rawToken.slice(0, 10) },
          { type: "json", value: [...principal.scopes] },
          { type: "instant", value: now },
        ],
        operationId: "auth.login.issueToken",
        readOnly: false,
      },
      ctx,
    );
    return {
      status: 200,
      data: {
        token: rawToken,
        tokenId: id,
        principal: { id: principal.id, scopes: principal.scopes },
      },
    };
  };
}

export const tokensListHandler: PluginHandler = async (_req, ctx, services) => {
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, name, token_prefix, scopes, created_at, revoked_at FROM api_tokens ORDER BY created_at DESC`,
      params: [],
      operationId: "tokens.list",
      readOnly: true,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      tokens: res.rows.map((r) => ({ ...r, scopes: parseJsonValue<string[]>(r.scopes, ["read"]) })),
    },
  };
};

export const tokensCreateHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "api-token";
  const scopes =
    Array.isArray(body.scopes) && body.scopes.length > 0
      ? body.scopes.filter((s): s is string => typeof s === "string")
      : ["read"];
  const rawToken = generateTokenSecret();
  const tokenHash = await sha256Hex(rawToken);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const p = pFor(services);
  await services.sql.execute(
    {
      sql: `INSERT INTO api_tokens (id, name, token_hash, token_prefix, scopes, created_at, revoked_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${jsonExpr(services, 5)}, ${p(6)}, NULL)`,
      params: [
        { type: "id", value: id },
        { type: "text", value: name },
        { type: "text", value: tokenHash },
        { type: "text", value: rawToken.slice(0, 10) },
        { type: "json", value: scopes },
        { type: "instant", value: now },
      ],
      operationId: "tokens.create",
      readOnly: false,
    },
    ctx,
  );
  return {
    status: 201,
    data: {
      token: rawToken,
      record: { id, name, token_prefix: rawToken.slice(0, 10), scopes, created_at: now, revoked_at: null },
    },
  };
};

export const tokensDeleteHandler: PluginHandler = async (req, ctx, services) => {
  const tokenId = req.params?.id;
  if (!tokenId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing token_id" });
  const p = pFor(services);
  const now = new Date().toISOString();
  const res = await services.sql.execute(
    {
      sql: `UPDATE api_tokens SET revoked_at = ${p(1)} WHERE id = ${p(2)} AND revoked_at IS NULL`,
      params: [
        { type: "instant", value: now },
        { type: "id", value: tokenId },
      ],
      operationId: "tokens.revoke",
      readOnly: false,
    },
    ctx,
  );
  if (res.affectedRows === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Token "${tokenId}" not found or already revoked` });
  }
  return { status: 200, data: { revoked: true, id: tokenId } };
};

export const itemUploadHandler: PluginHandler = async (req, ctx, services) => {
  if (!services.fileStorage) {
    throw new NiceProError({
      code: "UNSUPPORTED_CAPABILITY",
      message: "FileStorage is not configured for item uploads",
    });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const filename = typeof body.filename === "string" ? body.filename.trim() : "";
  const contentBase64 = typeof body.contentBase64 === "string" ? body.contentBase64 : "";
  const contentType = typeof body.contentType === "string" ? body.contentType : "application/octet-stream";
  if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "Invalid filename" });
  }
  if (!contentBase64) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "contentBase64 is required" });
  }

  const bytes = base64ToBytes(contentBase64);
  const id = crypto.randomUUID();
  const storageKey = `${id}-${filename}`;
  const stored = await services.fileStorage.put(storageKey, bytes, { contentType }, ctx);
  const now = new Date().toISOString();
  const p = pFor(services);
  const title = typeof body.title === "string" && body.title ? body.title : filename;
  const tags = Array.isArray(body.tags) ? body.tags : [];
  const meta = { file: { key: storageKey, size: stored.size, sha256: stored.sha256, contentType } };

  await services.sql.execute(
    {
      sql: `INSERT INTO items (id, type, title, content, content_hash, tags, note, meta, starred, use_count, source, source_url, source_person, published_at, created_at, updated_at, deleted_at, np_revision)
            VALUES (${p(1)}, 'file', ${p(2)}, ${p(3)}, ${p(4)}, ${jsonExpr(services, 5)}, '', ${jsonExpr(services, 6)}, ${p(7)}, 0, 'upload', '', '', '', ${p(8)}, ${p(9)}, NULL, 1)`,
      params: [
        { type: "id", value: id },
        { type: "text", value: title },
        { type: "text", value: `/api/files/${storageKey}` },
        { type: "text", value: stored.sha256 },
        { type: "json", value: tags },
        { type: "json", value: meta },
        { type: "boolean", value: false },
        { type: "instant", value: now },
        { type: "instant", value: now },
      ],
      operationId: "item.upload.insert",
      readOnly: false,
    },
    ctx,
  );
  return {
    status: 201,
    etag: '"1"',
    data: {
      item: { id, type: "file", title, content: `/api/files/${storageKey}`, meta },
      file: { key: storageKey, size: stored.size, sha256: stored.sha256, contentType },
    },
  };
};

/**
 * Extension compatibility endpoint: POST /api/inbox/:id/attachments
 * Attaches a binary file (via FileStorage) to an existing inbox entry's meta.attachments array.
 */
export const inboxAttachmentUploadHandler: PluginHandler = async (req, ctx, services) => {
  if (!services.fileStorage) {
    throw new NiceProError({
      code: "UNSUPPORTED_CAPABILITY",
      message: "FileStorage is not configured for inbox attachments",
    });
  }
  const entryId = req.params?.id;
  if (!entryId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing inbox entry id" });

  const p = pFor(services);
  const existing = await services.sql.execute<{ id: string; meta: unknown }>(
    {
      sql: `SELECT id, meta FROM inbox WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: entryId }],
      operationId: "inbox.attachments.check",
      readOnly: true,
    },
    ctx,
  );
  if (existing.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Inbox entry "${entryId}" not found` });
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const filename = typeof body.filename === "string" ? body.filename.trim() : "";
  const contentBase64 = typeof body.contentBase64 === "string" ? body.contentBase64 : "";
  const contentType = typeof body.contentType === "string" ? body.contentType : "application/octet-stream";
  if (!filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "Invalid filename" });
  }
  if (!contentBase64) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "contentBase64 is required" });
  }

  const bytes = base64ToBytes(contentBase64);
  const storageKey = `inbox-${entryId}-${crypto.randomUUID().slice(0, 8)}-${filename}`;
  const stored = await services.fileStorage.put(storageKey, bytes, { contentType }, ctx);
  const prevMeta = parseJsonValue<Record<string, unknown>>(existing.rows[0]!.meta, {});
  const prevAttachments = Array.isArray(prevMeta.attachments) ? prevMeta.attachments : [];
  const attachment = {
    key: storageKey,
    filename,
    url: `/api/files/${storageKey}`,
    size: stored.size,
    sha256: stored.sha256,
    contentType,
  };
  const nextMeta = { ...prevMeta, attachments: [...prevAttachments, attachment] };
  const now = new Date().toISOString();

  await services.sql.execute(
    {
      sql: `UPDATE inbox SET meta = ${jsonExpr(services, 1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND deleted_at IS NULL`,
      params: [
        { type: "json", value: nextMeta },
        { type: "instant", value: now },
        { type: "id", value: entryId },
      ],
      operationId: "inbox.attachments.update",
      readOnly: false,
    },
    ctx,
  );

  return { status: 201, data: { attachment, inboxId: entryId } };
};

export const fileDownloadHandler: PluginHandler = async (req, ctx, services) => {
  if (!services.fileStorage) {
    throw new NiceProError({
      code: "UNSUPPORTED_CAPABILITY",
      message: "FileStorage is not configured",
    });
  }
  const name = req.params?.name ?? "";
  if (!name || name.includes("..") || name.includes("/") || name.includes("\\")) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "Invalid file name" });
  }
  const got = await services.fileStorage.get(name, ctx);
  if (!got) {
    throw new NiceProError({ code: "NOT_FOUND", message: `File "${name}" not found` });
  }
  const chunks: Uint8Array[] = [];
  const reader = got.body.getReader();
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return {
    status: 200,
    contentType: got.meta.contentType,
    data: merged,
  };
};

export const itemReaderGetHandler: PluginHandler = async (req, ctx, services) => {
  const itemId = req.params?.id;
  if (!itemId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing item_id" });
  const p = pFor(services);
  const snap = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, item_id, content, content_type, source_url, updated_at FROM item_snapshots WHERE item_id = ${p(1)} AND kind = 'reader' ORDER BY updated_at DESC LIMIT 1`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.reader.get",
      readOnly: true,
    },
    ctx,
  );
  if (snap.rows.length > 0) {
    return { status: 200, data: { reader: snap.rows[0], cached: true } };
  }
  const itemRes = await services.sql.execute<{ id: string; title: string; content: string; source_url: string }>(
    {
      sql: `SELECT id, title, content, source_url FROM items WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.reader.fallback",
      readOnly: true,
    },
    ctx,
  );
  if (itemRes.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Item "${itemId}" not found` });
  }
  return {
    status: 200,
    data: {
      reader: {
        item_id: itemId,
        content: itemRes.rows[0]!.content,
        content_type: "text/markdown",
        source_url: itemRes.rows[0]!.source_url,
      },
      cached: false,
    },
  };
};

export const itemReaderRefreshHandler: PluginHandler = async (req, ctx, services) => {
  const itemId = req.params?.id;
  if (!itemId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing item_id" });
  const p = pFor(services);
  const itemRes = await services.sql.execute<{ id: string; content: string; source_url: string }>(
    {
      sql: `SELECT id, content, source_url FROM items WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: itemId }],
      operationId: "item.reader.checkItem",
      readOnly: true,
    },
    ctx,
  );
  if (itemRes.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Item "${itemId}" not found` });
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const content = typeof body.content === "string" ? body.content : itemRes.rows[0]!.content;
  const contentType = typeof body.content_type === "string" ? body.content_type : "text/markdown";
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await services.sql.execute(
    {
      sql: `INSERT INTO item_snapshots (id, item_id, kind, content, content_type, source_url, created_at, updated_at) VALUES (${p(1)}, ${p(2)}, 'reader', ${p(3)}, ${p(4)}, ${p(5)}, ${p(6)}, ${p(7)})`,
      params: [
        { type: "id", value: id },
        { type: "id", value: itemId },
        { type: "text", value: content },
        { type: "text", value: contentType },
        { type: "text", value: itemRes.rows[0]!.source_url },
        { type: "instant", value: now },
        { type: "instant", value: now },
      ],
      operationId: "item.reader.refresh",
      readOnly: false,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      refreshed: true,
      reader: { id, item_id: itemId, content, content_type: contentType, updated_at: now },
    },
  };
};

export const webhookEventsListHandler: PluginHandler = async (req, ctx, services) => {
  const hookId = req.params?.id;
  if (!hookId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing hook_id" });
  const p = pFor(services);
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, hook_id, event_type, payload, status, attempts, created_at, updated_at FROM webhook_events WHERE hook_id = ${p(1)} ORDER BY created_at DESC LIMIT 50`,
      params: [{ type: "id", value: hookId }],
      operationId: "webhooks.events.list",
      readOnly: true,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      events: res.rows.map((r) => ({ ...r, payload: parseJsonValue(r.payload, {}) })),
    },
  };
};

export const webhookTestHandler: PluginHandler = async (req, ctx, services) => {
  const hookId = req.params?.id;
  if (!hookId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing hook_id" });
  const p = pFor(services);
  const hookRes = await services.sql.execute<{ id: string; url: string }>(
    {
      sql: `SELECT id, url FROM webhooks WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: hookId }],
      operationId: "webhooks.test.check",
      readOnly: true,
    },
    ctx,
  );
  if (hookRes.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Webhook "${hookId}" not found` });
  }

  const outbox = new SqlOutboxEventStore(services.sql, services.dialect);
  await outbox.init(ctx);

  const eventId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const now = new Date().toISOString();
  const payload = { test: true, hookId, url: hookRes.rows[0]!.url, triggeredAt: now };

  const insertWebhookEvent: BoundStatement = {
    sql: `INSERT INTO webhook_events (id, hook_id, event_type, payload, status, attempts, created_at, updated_at) VALUES (${p(1)}, ${p(2)}, 'webhook.test', ${jsonExpr(services, 3)}, 'queued', 0, ${p(4)}, ${p(5)})`,
    params: [
      { type: "id", value: eventId },
      { type: "id", value: hookId },
      { type: "json", value: payload },
      { type: "instant", value: now },
      { type: "instant", value: now },
    ],
    operationId: "webhooks.test.insertEvent",
    readOnly: false,
  };
  const enqueueStmt = outbox.buildEnqueueStatement({
    eventId: outboxId,
    appId: ctx.appId,
    topic: "webhook.delivery",
    payload: { webhookEventId: eventId, ...payload },
    createdAt: now,
  });

  await services.sql.atomicBatch([insertWebhookEvent, enqueueStmt], ctx);
  return {
    status: 202,
    data: { queued: true, eventId, outboxId, hookId },
  };
};

export const backupStatusHandler: PluginHandler = async (_req, ctx, services) => {
  const p = pFor(services);
  const res = await services.sql.execute<{ value: unknown }>(
    {
      sql: `SELECT value FROM kv_settings WHERE key = ${p(1)}`,
      params: [{ type: "text", value: "backup.last" }],
      operationId: "backup.status",
      readOnly: true,
    },
    ctx,
  );
  const last = res.rows.length > 0 ? parseJsonValue<Record<string, unknown>>(res.rows[0]!.value, {}) : null;
  return { status: 200, data: { backup: last } };
};

export const backupRunHandler: PluginHandler = async (_req, ctx, services) => {
  const counts: Record<string, number> = {};
  for (const tbl of ["items", "inbox", "tasks", "annotations", "clipboard"]) {
    const res = await services.sql.execute<{ cnt: number | string }>(
      { sql: `SELECT COUNT(*) AS cnt FROM ${tbl}`, params: [], operationId: `backup.count.${tbl}`, readOnly: true },
      ctx,
    );
    counts[tbl] = Number(res.rows[0]?.cnt ?? 0);
  }
  const now = new Date().toISOString();
  const snapshot = { backupId: crypto.randomUUID(), ranAt: now, counts, mode: "logical-snapshot" };
  const p = pFor(services);
  await services.sql.execute(
    {
      sql: `INSERT INTO kv_settings (key, value, updated_at) VALUES (${p(1)}, ${jsonExpr(services, 2)}, ${p(3)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      params: [
        { type: "text", value: "backup.last" },
        { type: "json", value: snapshot },
        { type: "instant", value: now },
      ],
      operationId: "backup.run.record",
      readOnly: false,
    },
    ctx,
  );
  return { status: 200, data: { backup: snapshot } };
};

export const exportSnapshotHandler: PluginHandler = async (_req, ctx, services) => {
  const data: Record<string, unknown[]> = {};
  for (const tbl of ["items", "inbox", "tasks", "annotations", "clipboard"]) {
    const res = await services.sql.execute<Record<string, unknown>>(
      {
        sql: `SELECT * FROM ${tbl} WHERE deleted_at IS NULL ORDER BY id ASC`,
        params: [],
        operationId: `export.${tbl}`,
        readOnly: true,
      },
      ctx,
    );
    data[tbl] = res.rows.map((r) => ({
      ...r,
      ...("tags" in r ? { tags: parseJsonValue(r.tags, []) } : {}),
      ...("meta" in r ? { meta: parseJsonValue(r.meta, {}) } : {}),
      ...("anchor" in r ? { anchor: parseJsonValue(r.anchor, {}) } : {}),
    }));
  }
  return {
    status: 200,
    data: {
      appId: "hamsternest",
      exportedAt: new Date().toISOString(),
      webhookReplayPolicy: "paused",
      data,
    },
  };
};

export const importUrlsHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as { urls?: unknown };
  if (!Array.isArray(body.urls) || body.urls.length === 0) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "urls must be a non-empty array" });
  }
  const p = pFor(services);
  const now = new Date().toISOString();
  const importedIds: string[] = [];
  let skippedDuplicates = 0;

  for (const entry of body.urls) {
    const url = typeof entry === "string" ? entry.trim() : typeof (entry as { url?: unknown })?.url === "string" ? String((entry as { url: string }).url).trim() : "";
    const title = typeof entry === "object" && entry && typeof (entry as { title?: unknown }).title === "string" ? String((entry as { title: string }).title) : url;
    if (!url) continue;

    const hash = await sha256Hex(url);
    const dup = await services.sql.execute<{ id: string }>(
      {
        sql: `SELECT id FROM items WHERE content_hash = ${p(1)} AND deleted_at IS NULL LIMIT 1`,
        params: [{ type: "text", value: hash }],
        operationId: "import.urls.dedup",
        readOnly: true,
      },
      ctx,
    );
    if (dup.rows.length > 0) {
      skippedDuplicates++;
      continue;
    }
    const id = crypto.randomUUID();
    await services.sql.execute(
      {
        sql: `INSERT INTO items (id, type, title, content, content_hash, tags, note, meta, starred, use_count, source, source_url, source_person, published_at, created_at, updated_at, deleted_at, np_revision)
              VALUES (${p(1)}, 'link', ${p(2)}, ${p(3)}, ${p(4)}, ${jsonExpr(services, 5)}, '', ${jsonExpr(services, 6)}, ${p(7)}, 0, 'import', ${p(8)}, '', '', ${p(9)}, ${p(10)}, NULL, 1)`,
        params: [
          { type: "id", value: id },
          { type: "text", value: title },
          { type: "text", value: url },
          { type: "text", value: hash },
          { type: "json", value: [] },
          { type: "json", value: {} },
          { type: "boolean", value: false },
          { type: "text", value: url },
          { type: "instant", value: now },
          { type: "instant", value: now },
        ],
        operationId: "import.urls.insert",
        readOnly: false,
      },
      ctx,
    );
    importedIds.push(id);
  }
  return {
    status: 201,
    data: { imported: importedIds.length, skippedDuplicates, ids: importedIds },
  };
};
