import { NiceProError, type BoundStatement, type SqlProvider } from "@nicepro/core";
import {
  ApplicationKernel,
  escapeLikePattern,
  type EntityDefinition,
  type OperationSpec,
  type PluginHandler,
  type RouteSpec,
  type SqlDialectFamily,
} from "@nicepro/query";

export const PROMPTS_DDL: Readonly<Record<SqlDialectFamily, readonly string[]>> = {
  "sqlite-family": [
    `CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      template TEXT NOT NULL,
      variables TEXT NOT NULL DEFAULT '[]',
      tags TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      use_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS prompt_runs (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      variables_used TEXT NOT NULL DEFAULT '{}',
      rendered TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`,
  ],
  postgres: [
    `CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      template TEXT NOT NULL,
      variables JSONB NOT NULL DEFAULT '[]'::jsonb,
      tags JSONB NOT NULL DEFAULT '[]'::jsonb,
      pinned BOOLEAN NOT NULL DEFAULT FALSE,
      use_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS prompt_runs (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      variables_used JSONB NOT NULL DEFAULT '{}'::jsonb,
      rendered TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )`,
  ],
};

export const PROMPTS_ALL_TABLES: readonly string[] = ["prompt_runs", "prompts"];

export const PROMPTS_ENTITIES: Readonly<Record<string, EntityDefinition>> = {
  prompts: {
    name: "prompts",
    table: "prompts",
    primaryKey: "id",
    softDeleteField: "deleted_at",
    revisionColumn: "np_revision",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      slug: { name: "slug", type: "text", required: true },
      title: { name: "title", type: "text", required: true },
      category: { name: "category", type: "text", defaultValue: "general" },
      template: { name: "template", type: "text", required: true },
      variables: { name: "variables", type: "json", defaultValue: [] },
      tags: { name: "tags", type: "json", defaultValue: [] },
      pinned: { name: "pinned", type: "boolean", defaultValue: false },
      use_count: { name: "use_count", type: "int32", defaultValue: 0, writable: false },
      created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
      updated_at: { name: "updated_at", type: "instant", generated: "now", writable: false },
      deleted_at: { name: "deleted_at", type: "instant", nullable: true, defaultValue: null, writable: false },
    },
  },
  prompt_runs: {
    name: "prompt_runs",
    table: "prompt_runs",
    primaryKey: "id",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      prompt_id: { name: "prompt_id", type: "id", required: true },
      variables_used: { name: "variables_used", type: "json", defaultValue: {} },
      rendered: { name: "rendered", type: "text", required: true },
      note: { name: "note", type: "text", defaultValue: "" },
      created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
    },
  },
};

export const PROMPTS_OPERATIONS: Readonly<Record<string, OperationSpec>> = {
  "prompt.list": { id: "prompt.list", template: "generic.list", entity: "prompts", scopesAny: ["read", "write"], listEnvelope: "prompts" },
  "prompt.get": { id: "prompt.get", template: "generic.get", entity: "prompts", scopesAny: ["read", "write"], envelope: "prompt" },
  "prompt.create": { id: "prompt.create", template: "generic.create", entity: "prompts", scopesAny: ["write"], envelope: "prompt" },
  "prompt.patch": { id: "prompt.patch", template: "generic.patch", entity: "prompts", scopesAny: ["write"], requires: ["compareAndSwap"], envelope: "prompt" },
  "prompt.delete": { id: "prompt.delete", template: "generic.delete", entity: "prompts", scopesAny: ["write"] },
  "prompt.restore": { id: "prompt.restore", template: "generic.restore", entity: "prompts", scopesAny: ["write"] },
  "prompt.search": { id: "prompt.search", handler: "prompts.search", scopesAny: ["read", "write"] },
  "prompt.render": { id: "prompt.render", handler: "prompts.render", scopesAny: ["write"], requires: ["atomicBatch"] },
  "prompt.runs.list": { id: "prompt.runs.list", handler: "prompts.runsList", scopesAny: ["read", "write"] },
};

// Static subpaths registered before parameterized :id routes
export const PROMPTS_ROUTES: readonly RouteSpec[] = [
  { method: "GET", path: "/api/prompts", operation: "prompt.list" },
  { method: "POST", path: "/api/prompts", operation: "prompt.create" },
  { method: "GET", path: "/api/prompts/search", operation: "prompt.search" },
  { method: "GET", path: "/api/prompts/:id", operation: "prompt.get" },
  { method: "PATCH", path: "/api/prompts/:id", operation: "prompt.patch" },
  { method: "DELETE", path: "/api/prompts/:id", operation: "prompt.delete" },
  { method: "POST", path: "/api/prompts/:id/restore", operation: "prompt.restore" },
  { method: "POST", path: "/api/prompts/:id/render", operation: "prompt.render" },
  { method: "GET", path: "/api/prompts/:id/runs", operation: "prompt.runs.list" },
];

function parseJson<T>(val: unknown, fallback: T): T {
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

const searchPromptsHandler: PluginHandler = async (req, ctx, services) => {
  const q = (req.query?.q ?? "").trim();
  const p = (i: number) => (services.dialect === "postgres" ? `$${i}` : "?");
  if (!q) {
    return { status: 200, data: { query: "", prompts: [] } };
  }
  const pat = `%${escapeLikePattern(q)}%`;
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, slug, title, category, template, variables, tags, pinned, use_count, np_revision
            FROM prompts
            WHERE deleted_at IS NULL AND (title LIKE ${p(1)} ESCAPE '\\' OR category LIKE ${p(2)} ESCAPE '\\' OR template LIKE ${p(3)} ESCAPE '\\')
            ORDER BY pinned DESC, use_count DESC, updated_at DESC LIMIT 50`,
      params: [
        { type: "text", value: pat },
        { type: "text", value: pat },
        { type: "text", value: pat },
      ],
      operationId: "prompt.search",
      readOnly: true,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      query: q,
      prompts: res.rows.map((r) => ({
        ...r,
        pinned: Boolean(r.pinned),
        variables: parseJson(r.variables, []),
        tags: parseJson(r.tags, []),
      })),
    },
  };
};

/**
 * Renders a prompt template with `{{var}}` substitution, validates required variables,
 * and atomically increments `prompts.use_count` + inserts a `prompt_runs` history row in ONE atomicBatch.
 */
const renderPromptHandler: PluginHandler = async (req, ctx, services) => {
  const promptId = req.params?.id;
  if (!promptId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing prompt id" });
  const p = (i: number) => (services.dialect === "postgres" ? `$${i}` : "?");
  const jsonExpr = (i: number) => (services.dialect === "postgres" ? `CAST($${i} AS jsonb)` : "?");

  const found = await services.sql.execute<{
    id: string;
    template: string;
    variables: unknown;
    use_count: number;
  }>(
    {
      sql: `SELECT id, template, variables, use_count FROM prompts WHERE id = ${p(1)} AND deleted_at IS NULL`,
      params: [{ type: "id", value: promptId }],
      operationId: "prompt.render.read",
      readOnly: true,
    },
    ctx,
  );
  if (found.rows.length === 0) {
    throw new NiceProError({ code: "NOT_FOUND", message: `Prompt "${promptId}" not found` });
  }
  const row = found.rows[0]!;
  const requiredVars = parseJson<string[]>(row.variables, []);
  const body = (req.body ?? {}) as { variables?: Record<string, unknown>; note?: string };
  const supplied = body.variables && typeof body.variables === "object" ? body.variables : {};

  const missing = requiredVars.filter((v) => !(v in supplied) || supplied[v] === undefined || supplied[v] === null);
  if (missing.length > 0) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Missing required template variables: ${missing.join(", ")}`,
      details: { missing },
    });
  }

  const rendered = row.template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) =>
    key in supplied ? String(supplied[key]) : match,
  );

  const runId = crypto.randomUUID();
  const now = new Date().toISOString();
  const note = typeof body.note === "string" ? body.note : "";

  const incStmt: BoundStatement = {
    sql: `UPDATE prompts SET use_count = use_count + 1, updated_at = ${p(1)}, np_revision = np_revision + 1 WHERE id = ${p(2)} AND deleted_at IS NULL`,
    params: [
      { type: "instant", value: now },
      { type: "id", value: promptId },
    ],
    operationId: "prompt.render.incCount",
    readOnly: false,
  };
  const insertRunStmt: BoundStatement = {
    sql: `INSERT INTO prompt_runs (id, prompt_id, variables_used, rendered, note, created_at) VALUES (${p(1)}, ${p(2)}, ${jsonExpr(3)}, ${p(4)}, ${p(5)}, ${p(6)})`,
    params: [
      { type: "id", value: runId },
      { type: "id", value: promptId },
      { type: "json", value: supplied },
      { type: "text", value: rendered },
      { type: "text", value: note },
      { type: "instant", value: now },
    ],
    operationId: "prompt.render.insertRun",
    readOnly: false,
  };

  await services.sql.atomicBatch([incStmt, insertRunStmt], ctx);
  return {
    status: 200,
    data: {
      runId,
      promptId,
      rendered,
      useCount: Number(row.use_count) + 1,
    },
  };
};

const listRunsHandler: PluginHandler = async (req, ctx, services) => {
  const promptId = req.params?.id;
  if (!promptId) throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing prompt id" });
  const p = (i: number) => (services.dialect === "postgres" ? `$${i}` : "?");
  const res = await services.sql.execute<Record<string, unknown>>(
    {
      sql: `SELECT id, prompt_id, variables_used, rendered, note, created_at FROM prompt_runs WHERE prompt_id = ${p(1)} ORDER BY created_at DESC LIMIT 50`,
      params: [{ type: "id", value: promptId }],
      operationId: "prompt.runs.list",
      readOnly: true,
    },
    ctx,
  );
  return {
    status: 200,
    data: {
      runs: res.rows.map((r) => ({ ...r, variables_used: parseJson(r.variables_used, {}) })),
    },
  };
};

export async function initializePromptsSchema(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
): Promise<void> {
  const ctx = {
    appId: "prompts-vault",
    profileId: "schema-init",
    profileRevision: "rev-0",
    requestId: "schema-init",
    principal: { id: "system", scopes: ["admin"] },
    signal: new AbortController().signal,
  };
  for (const ddl of PROMPTS_DDL[dialect]) {
    await provider.execute({ sql: ddl, params: [], operationId: "schema.init", readOnly: false }, ctx);
  }
}

export function createPromptsKernel(options: {
  readonly sqlProvider: SqlProvider;
  readonly profileId: string;
  readonly profileRevision: string;
}): ApplicationKernel {
  return new ApplicationKernel({
    appId: "prompts-vault",
    profileId: options.profileId,
    profileRevision: options.profileRevision,
    entities: PROMPTS_ENTITIES,
    operations: PROMPTS_OPERATIONS,
    routes: PROMPTS_ROUTES,
    sqlProvider: options.sqlProvider,
    plugins: {
      "prompts.search": searchPromptsHandler,
      "prompts.render": renderPromptHandler,
      "prompts.runsList": listRunsHandler,
    },
  });
}

export const appManifest = {
  appId: "prompts-vault" as const,
  schemaVersion: 1,
  entities: PROMPTS_ENTITIES,
  entityOrder: ["prompts", "prompt_runs"] as readonly string[],
  routes: PROMPTS_ROUTES,
  initializeSchema: initializePromptsSchema,
  createKernel: createPromptsKernel,
};
