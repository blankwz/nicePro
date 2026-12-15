# New nicePro Application Pack Template

Use this blueprint to scaffold a new business application pack `applications/<app>/` that automatically works across SQLite, PostgreSQL, remote libSQL, and Cloudflare D1 (Node & Workers) with zero changes to `@nicepro/core`.

## 1. `applications/<app>/package.json`

```json
{
  "name": "@nicepro/app-example",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "build": "tsc -p tsconfig.json"
  },
  "dependencies": {
    "@nicepro/core": "workspace:*",
    "@nicepro/query": "workspace:*"
  }
}
```

## 2. `applications/<app>/tsconfig.json` (Pure Web — Zero Node Globals)

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "lib": ["ES2022", "DOM"],
    "types": [],
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src/**/*.ts"]
}
```

## 3. `applications/<app>/src/index.ts`

```ts
import { NiceProError, type FileStorage, type SqlProvider } from "@nicepro/core";
import {
  ApplicationKernel,
  type EntityDefinition,
  type OperationSpec,
  type PluginHandler,
  type RouteSpec,
  type SqlDialectFamily,
} from "@nicepro/query";

export const EXAMPLE_DDL: Readonly<Record<SqlDialectFamily, readonly string[]>> = {
  "sqlite-family": [
    `CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
  ],
  postgres: [
    `CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      meta JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )`,
  ],
};

export const EXAMPLE_ENTITIES: Readonly<Record<string, EntityDefinition>> = {
  records: {
    name: "records",
    table: "records",
    primaryKey: "id",
    softDeleteField: "deleted_at",
    revisionColumn: "np_revision",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      code: { name: "code", type: "text", required: true },
      title: { name: "title", type: "text", defaultValue: "" },
      active: { name: "active", type: "boolean", defaultValue: true },
      meta: { name: "meta", type: "json", defaultValue: {} },
      created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
      updated_at: { name: "updated_at", type: "instant", generated: "now", writable: false },
      deleted_at: { name: "deleted_at", type: "instant", nullable: true, defaultValue: null, writable: false },
    },
  },
};

export const EXAMPLE_OPERATIONS: Readonly<Record<string, OperationSpec>> = {
  "record.list": { id: "record.list", template: "generic.list", entity: "records", scopesAny: ["read", "write"], listEnvelope: "records" },
  "record.get": { id: "record.get", template: "generic.get", entity: "records", scopesAny: ["read", "write"], envelope: "record" },
  "record.create": { id: "record.create", template: "generic.create", entity: "records", scopesAny: ["write"], envelope: "record" },
  "record.patch": { id: "record.patch", template: "generic.patch", entity: "records", scopesAny: ["write"], requires: ["compareAndSwap"], envelope: "record" },
  "record.delete": { id: "record.delete", template: "generic.delete", entity: "records", scopesAny: ["write"] },
  "record.restore": { id: "record.restore", template: "generic.restore", entity: "records", scopesAny: ["write"] },
  "record.archiveAll": { id: "record.archiveAll", handler: "example.archiveAll", scopesAny: ["write"], requires: ["atomicBatch"] },
};

// Always place static subpaths BEFORE parameterized :id routes
export const EXAMPLE_ROUTES: readonly RouteSpec[] = [
  { method: "GET", path: "/api/records", operation: "record.list" },
  { method: "POST", path: "/api/records", operation: "record.create" },
  { method: "POST", path: "/api/records/archive-all", operation: "record.archiveAll" },
  { method: "GET", path: "/api/records/:id", operation: "record.get" },
  { method: "PATCH", path: "/api/records/:id", operation: "record.patch" },
  { method: "DELETE", path: "/api/records/:id", operation: "record.delete" },
  { method: "POST", path: "/api/records/:id/restore", operation: "record.restore" },
];

const archiveAllHandler: PluginHandler = async (req, ctx, services) => {
  const body = (req.body ?? {}) as { ids?: string[] };
  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "ids must be a non-empty array" });
  }
  const p = (i: number) => (services.dialect === "postgres" ? `$${i}` : "?");
  const now = new Date().toISOString();
  const results = await services.sql.atomicBatch(
    body.ids.map((id) => ({
      sql: `UPDATE records SET active = ${p(1)}, updated_at = ${p(2)}, np_revision = np_revision + 1 WHERE id = ${p(3)} AND deleted_at IS NULL`,
      params: [
        { type: "boolean", value: false },
        { type: "instant", value: now },
        { type: "id", value: id },
      ],
      operationId: "record.archiveAll",
      readOnly: false,
    })),
    ctx,
  );
  return { status: 200, data: { archived: results.reduce((s, r) => s + r.affectedRows, 0) } };
};

export async function initializeExampleSchema(provider: SqlProvider, dialect: SqlDialectFamily): Promise<void> {
  const ctx = {
    appId: "example",
    profileId: "init",
    profileRevision: "rev-0",
    requestId: "init",
    principal: { id: "system", scopes: ["admin"] },
    signal: new AbortController().signal,
  };
  for (const ddl of EXAMPLE_DDL[dialect]) {
    await provider.execute({ sql: ddl, params: [], operationId: "schema.init", readOnly: false }, ctx);
  }
}

export function createExampleKernel(options: {
  readonly sqlProvider: SqlProvider;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly fileStorage?: FileStorage;
}): ApplicationKernel {
  return new ApplicationKernel({
    appId: "example",
    profileId: options.profileId,
    profileRevision: options.profileRevision,
    entities: EXAMPLE_ENTITIES,
    operations: EXAMPLE_OPERATIONS,
    routes: EXAMPLE_ROUTES,
    sqlProvider: options.sqlProvider,
    ...(options.fileStorage ? { fileStorage: options.fileStorage } : {}),
    plugins: { "example.archiveAll": archiveAllHandler },
  });
}
```

## 4. Verification Checklist for Any New App Pack

1. Run `pnpm install --offline && pnpm build && pnpm typecheck` — confirms zero Node globals leaked into `applications/<app>/`.
2. Add a 4-engine test in `tests/e2e/` running the same workflow on SQLite, Miniflare D1, and (`it.skipIf`) Docker PostgreSQL + Docker remote `sqld`.
3. Run `pnpm probe:workers` — confirms `0` Node/SQLite violations in Workers bundle.
4. Run `exportMigrationBundle` → `verifyMigrationBundle` → `importMigrationBundle` across at least SQLite ↔ PostgreSQL to prove type round-trip (`boolean`, `json`/`JSONB`, `int64`, `deleted_at`, `np_revision`).
