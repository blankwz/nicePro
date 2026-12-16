import fs from "node:fs";
import path from "node:path";
import type { AppManifestEntry } from "./index.js";

const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

function toPascal(id: string): string {
  return id
    .split("-")
    .map((s) => (s.length > 0 ? s[0]!.toUpperCase() + s.slice(1) : ""))
    .join("");
}

function toConstPrefix(id: string): string {
  return id.replace(/-/g, "_").toUpperCase();
}

export interface ScaffoldResult {
  readonly ok: true;
  readonly appId: string;
  readonly dir: string;
  readonly files: readonly string[];
}

export function scaffoldAppPack(options: {
  readonly appId: string;
  readonly targetDir: string;
}): ScaffoldResult {
  const { appId } = options;
  const targetDir = path.resolve(options.targetDir);

  if (!APP_ID_PATTERN.test(appId)) {
    throw new Error(
      `Invalid appId "${appId}": must start with lowercase letter and contain only a-z, 0-9, and hyphens (2-64 chars)`,
    );
  }
  if (fs.existsSync(targetDir)) {
    throw new Error(`Target directory already exists and will not be overwritten: ${targetDir}`);
  }

  const pascal = toPascal(appId);
  const upper = toConstPrefix(appId);
  const tableName = `${appId.replace(/-/g, "_")}_records`;

  const files: Record<string, string> = {
    "package.json": `${JSON.stringify(
      {
        name: `@nicepro/app-${appId}`,
        version: "0.1.0",
        private: true,
        license: "MIT",
        type: "module",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            default: "./dist/index.js",
          },
        },
        scripts: {
          typecheck: "tsc --noEmit",
          build: "tsc -p tsconfig.json",
        },
        dependencies: {
          "@nicepro/core": "workspace:*",
          "@nicepro/query": "workspace:*",
        },
      },
      null,
      2,
    )}\n`,
    "tsconfig.json": `${JSON.stringify(
      {
        extends: "../../tsconfig.base.json",
        compilerOptions: {
          lib: ["ES2022", "DOM"],
          types: [],
          rootDir: "src",
          outDir: "dist",
        },
        include: ["src/**/*.ts"],
      },
      null,
      2,
    )}\n`,
    "src/schema.ts": `import type { EntityDefinition, SqlDialectFamily } from "@nicepro/query";

export const ${upper}_DDL: Readonly<Record<SqlDialectFamily, readonly string[]>> = {
  "sqlite-family": [
    \`CREATE TABLE IF NOT EXISTS ${tableName} (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )\`,
  ],
  postgres: [
    \`CREATE TABLE IF NOT EXISTS ${tableName} (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      tags JSONB NOT NULL DEFAULT '[]'::jsonb,
      archived BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      np_revision INTEGER NOT NULL DEFAULT 1
    )\`,
  ],
};

export const ${upper}_ALL_TABLES: readonly string[] = ["${tableName}"];

export const ${upper}_ENTITIES: Readonly<Record<string, EntityDefinition>> = {
  records: {
    name: "records",
    table: "${tableName}",
    primaryKey: "id",
    softDeleteField: "deleted_at",
    revisionColumn: "np_revision",
    fields: {
      id: { name: "id", type: "id", generated: "uuid", writable: false },
      slug: { name: "slug", type: "text", required: true, unique: true },
      title: { name: "title", type: "text", required: true },
      body: { name: "body", type: "text", defaultValue: "" },
      tags: { name: "tags", type: "json", defaultValue: [] },
      archived: { name: "archived", type: "boolean", defaultValue: false },
      created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
      updated_at: { name: "updated_at", type: "instant", generated: "now", writable: false },
      deleted_at: { name: "deleted_at", type: "instant", nullable: true, defaultValue: null, writable: false },
    },
  },
};
`,
    "src/index.ts": `import type { SqlProvider } from "@nicepro/core";
import {
  ApplicationKernel,
  type OperationSpec,
  type RouteSpec,
  type SqlDialectFamily,
} from "@nicepro/query";
import { ${upper}_ALL_TABLES, ${upper}_DDL, ${upper}_ENTITIES } from "./schema.js";

export { ${upper}_ALL_TABLES, ${upper}_DDL, ${upper}_ENTITIES };

export const ${upper}_OPERATIONS: Readonly<Record<string, OperationSpec>> = {
  "record.list": {
    id: "record.list",
    template: "generic.list",
    entity: "records",
    scopesAny: ["read", "write"],
    listEnvelope: "records",
  },
  "record.get": {
    id: "record.get",
    template: "generic.get",
    entity: "records",
    scopesAny: ["read", "write"],
    envelope: "record",
  },
  "record.create": {
    id: "record.create",
    template: "generic.create",
    entity: "records",
    scopesAny: ["write"],
    envelope: "record",
  },
  "record.patch": {
    id: "record.patch",
    template: "generic.patch",
    entity: "records",
    scopesAny: ["write"],
    requires: ["compareAndSwap"],
    envelope: "record",
  },
  "record.delete": {
    id: "record.delete",
    template: "generic.delete",
    entity: "records",
    scopesAny: ["write"],
  },
  "record.restore": {
    id: "record.restore",
    template: "generic.restore",
    entity: "records",
    scopesAny: ["write"],
  },
};

export const ${upper}_ROUTES: readonly RouteSpec[] = [
  { method: "GET", path: "/api/records", operation: "record.list" },
  { method: "POST", path: "/api/records", operation: "record.create" },
  { method: "GET", path: "/api/records/:id", operation: "record.get" },
  { method: "PATCH", path: "/api/records/:id", operation: "record.patch" },
  { method: "DELETE", path: "/api/records/:id", operation: "record.delete" },
  { method: "POST", path: "/api/records/:id/restore", operation: "record.restore" },
];

export async function initialize${pascal}Schema(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
): Promise<void> {
  const ctx = {
    appId: "${appId}",
    profileId: "schema-init",
    profileRevision: "rev-0",
    requestId: "schema-init",
    principal: { id: "system", scopes: ["admin"] },
    signal: new AbortController().signal,
  };
  for (const ddl of ${upper}_DDL[dialect]) {
    await provider.execute({ sql: ddl, params: [], operationId: "schema.init", readOnly: false }, ctx);
  }
}

export function create${pascal}Kernel(options: {
  readonly sqlProvider: SqlProvider;
  readonly profileId: string;
  readonly profileRevision: string;
}): ApplicationKernel {
  return new ApplicationKernel({
    appId: "${appId}",
    profileId: options.profileId,
    profileRevision: options.profileRevision,
    entities: ${upper}_ENTITIES,
    operations: ${upper}_OPERATIONS,
    routes: ${upper}_ROUTES,
    sqlProvider: options.sqlProvider,
  });
}

export const appManifest = {
  appId: "${appId}" as const,
  schemaVersion: 1,
  entities: ${upper}_ENTITIES,
  entityOrder: ["records"] as readonly string[],
  routes: ${upper}_ROUTES,
  initializeSchema: initialize${pascal}Schema,
  createKernel: create${pascal}Kernel,
};
`,
    [`test/${appId}.test.ts`]: `import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import { ${upper}_ALL_TABLES, appManifest } from "../src/index.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-${appId}-"));
afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

function makeCtx(): ExecutionContext {
  return {
    appId: "${appId}",
    profileId: "test",
    profileRevision: "rev-1",
    requestId: "req-1",
    principal: { id: "tester", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

describe("${appId} app contract", () => {
  it("runs generic CRUD + CAS + soft-delete/restore on SQLite", async () => {
    const provider = new SqliteProvider({
      filePath: path.join(tmpDir, "${appId}.sqlite"),
      datasetId: "ds-${appId}-sqlite",
    });
    try {
      await appManifest.initializeSchema(provider, "sqlite-family");
      const kernel = appManifest.createKernel({
        sqlProvider: provider,
        profileId: "sqlite-test",
        profileRevision: "rev-1",
      });
      const ctx = makeCtx();
      const created = await kernel.executeOperation(
        "record.create",
        { body: { slug: "hello", title: "Hello World", tags: ["demo"] } },
        ctx,
      );
      expect(created.status).toBe(201);
      const id = ((created.data as { record: { id: string } }).record).id;

      const patched = await kernel.executeOperation(
        "record.patch",
        { params: { id }, body: { title: "Updated" }, ifMatch: created.etag },
        ctx,
      );
      expect(patched.status).toBe(200);

      const del = await kernel.executeOperation("record.delete", { params: { id } }, ctx);
      expect(del.status).toBe(200);
      const res = await kernel.executeOperation("record.restore", { params: { id } }, ctx);
      expect(res.status).toBe(200);
    } finally {
      await provider.close();
    }
  });

  const pgDsn = process.env.NICEPRO_PG_DSN;
  it.skipIf(!pgDsn)("runs identical generic CRUD on PostgreSQL", async () => {
    const provider = new PostgresProvider({ connectionString: pgDsn!, datasetId: "ds-${appId}-pg" });
    try {
      for (const tbl of ${upper}_ALL_TABLES) {
        await provider.execute(
          { sql: \`DROP TABLE IF EXISTS \${tbl}\`, params: [], operationId: "test.drop", readOnly: false },
          makeCtx(),
        );
      }
      await appManifest.initializeSchema(provider, "postgres");
      const kernel = appManifest.createKernel({
        sqlProvider: provider,
        profileId: "pg-test",
        profileRevision: "rev-1",
      });
      const created = await kernel.executeOperation(
        "record.create",
        { body: { slug: "hello-pg", title: "Hello PG", tags: ["pg"] } },
        makeCtx(),
      );
      expect(created.status).toBe(201);
    } finally {
      await provider.close();
    }
  });
});
`,
    "README.md": `# @nicepro/app-${appId}

Generated by \`nicepro init ${appId}\`.

## Build & Test

\`\`\`bash
pnpm install
pnpm --filter @nicepro/app-${appId} build
pnpm vitest run ${path.relative(process.cwd(), targetDir).replace(/\\/g, "/")}/test/${appId}.test.ts
\`\`\`
`,
  };

  const written: string[] = [];
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(targetDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    written.push(relPath);
  }

  return {
    ok: true,
    appId,
    dir: targetDir,
    files: written,
  };
}

function operationToMethodName(operation: string): string {
  const parts = operation.split(/[^a-zA-Z0-9]+/).filter(Boolean);
  return parts
    .map((p, idx) => (idx === 0 ? p.toLowerCase() : p[0]!.toUpperCase() + p.slice(1)))
    .join("");
}

/**
 * Generates a pure-Web TypeScript client file wrapping @nicepro/client for all routes in an AppManifest.
 */
export function generateTypedClientSource(manifest: AppManifestEntry): string {
  const pascal = toPascal(manifest.appId);
  const methods: string[] = [];
  const usedNames = new Set<string>();

  for (const route of manifest.routes) {
    let name = operationToMethodName(route.operation);
    if (usedNames.has(name)) {
      name = `${name}_${route.method.toLowerCase()}`;
    }
    usedNames.add(name);
    methods.push(
      `    ${name}<T = unknown>(options?: ClientRequestOptions): Promise<ClientResponse<T>> {\n` +
        `      return client.request<T>("${route.method}", "${route.path}", options);\n` +
        `    },`,
    );
  }

  return `// Auto-generated by nicepro gen client for app "${manifest.appId}"
// Pure Web client (fetch only, zero Node dependencies)
import {
  createClient,
  type ClientRequestOptions,
  type ClientResponse,
  type CreateClientOptions,
} from "@nicepro/client";

export function create${pascal}Client(options: CreateClientOptions) {
  const client = createClient(options);
  return {
    raw: client,
${methods.join("\n")}
  };
}
`;
}
