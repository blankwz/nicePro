---
name: nicepro-framework
description: >-
  Complete engineering guide and playbook for building applications, data providers,
  HTTP API connectors, cross-database migrations, and Node/Workers deployments on the
  nicePro universal data-access framework. Activate whenever creating a new nicePro
  application pack, adding entities/routes/plugins, wiring SQLite/PostgreSQL/remote libSQL/Cloudflare D1,
  integrating legacy HTTP APIs via StandardHttpConnector, running cross-engine migrations,
  or operating the nicePro Admin Console and CLI.
---

# nicePro Framework Engineering Skill

Use this skill whenever you build on, extend, migrate, or debug applications powered by **nicePro** (`G:\AICODE\202611_nicePro`).

## 1. Core Mental Model & Non-Negotiable Rules

nicePro is a **business-agnostic data access & application infrastructure framework** supporting **4 SQL databases in v1** (SQLite, PostgreSQL, remote libSQL `sqld`, Cloudflare D1 Binding & REST) plus a **separate HTTP API Connector**.

Always enforce these 6 hard invariants:

1. **Zero business logic in core**: `@nicepro/core` and `@nicepro/query` must NEVER contain app table names, routes, domains, or business branches. All domain models, DDL, routes, and plugins live strictly under `applications/<app>/`.
2. **Pure Web vs Node boundary**: `@nicepro/core`, `@nicepro/query`, `@nicepro/provider-d1`, `@nicepro/connector-http`, `@nicepro/storage-r2`, `@nicepro/runtime-workers`, and `applications/*` MUST declare `"types": []` in `tsconfig.json` and NEVER import `node:*` modules or `better-sqlite3`. Use Web Crypto (`crypto.subtle`, `crypto.randomUUID()`).
3. **SQL Provider ≠ HTTP Connector**: Legacy HTTP APIs use `@nicepro/connector-http` (`StandardHttpConnector`), NEVER `SqlProvider`. Never fake SQL transactions or full-DB snapshot exports over an HTTP API.
4. **No silent degradation**:
   - Remote libSQL MUST reject `file:`, `:memory:`, and `sqlite:` URLs at construction time.
   - `D1BindingProvider` explicitly declares `interactiveTransactions: "unsupported"` (uses native `db.batch()` for `atomicBatch`).
   - `D1RestProvider` explicitly declares `atomicBatch: "unverified"` and throws `UNSUPPORTED_CAPABILITY` if called; write timeouts map to `COMMIT_UNKNOWN` with `retryable: false`.
   - PostgreSQL `atomicBatch` / transactions MUST pin to ONE `PoolClient` (`BEGIN` → queries → `COMMIT`/`ROLLBACK` → `client.release()`).
   - Never emulate cross-DB compatibility via global SQL string replacement; use `@nicepro/config`'s lexical SQL parameter compiler or dialect-aware statements (`?` for `sqlite-family`, `$1..$n` + `CAST($n AS jsonb)` for `postgres`).
5. **Explicit operational safety**: Separate **save profile → diagnose → migrate/verify → activate (`confirmDatasetId`)**. Never auto-migrate, never auto-failover to another DB, never dual-write automatically, and never store raw secrets (use `SecretRef`: `env:` / `binding:` / `secret:`).
6. **Honest test reporting**: Real-backend tests and unit mocks must be separated; missing env vars MUST use `describe.skipIf` / `it.skipIf` so unrun tests show as `skipped`, never silently disappearing.

---

## 2. Workspace Package Map

| Package | Runtime | Primary Exports & Role |
|---|---|---|
| `@nicepro/core` | Pure Web | `NiceProError`, `errorCodeToHttpStatus`, `CapabilityMatrix`, `SecretRef`, `redactValue`/`redactString`, `SqlProvider`, `HttpConnector`, `FileStorage`, `AuthVerifier` |
| `@nicepro/config` | Node | `validateConfigDocument`, `validateYamlFile`, `compileNamedSqlParams`, `SecretResolver`, `assertRemoteLibSqlUrl`, `auditDraftExamples` |
| `@nicepro/query` | Pure Web | `ApplicationKernel`, `EntityDefinition`, `OperationSpec`, `RouteSpec`, `PluginHandler`, `escapeLikePattern`, `SqlOutboxEventStore`, `SchemaMigrationRunner` |
| `@nicepro/provider-sqlite` | Node only | `SqliteProvider` (`better-sqlite3`, WAL, `db.transaction` atomicBatch) |
| `@nicepro/provider-postgres` | Node | `PostgresProvider` (`pg.Pool`, pinned `PoolClient`, SQLSTATE mapping, DSN redaction) |
| `@nicepro/provider-libsql` | Node | `LibSqlProvider` (`@libsql/client`, remote-only guard, `"write"` batch) |
| `@nicepro/provider-d1` | Pure Web | `D1BindingProvider` (Workers `db.batch`) & `D1RestProvider` (Node/Web REST API) |
| `@nicepro/connector-http` | Pure Web | `StandardHttpConnector`, `paginateConnector` (`allowedHosts`, body allowlist, no cookie forwarding, 409/401/429 mapping) |
| `@nicepro/storage-filesystem` | Node | `FilesystemFileStorage` (root containment, atomic rename, SHA-256) |
| `@nicepro/storage-r2` | Pure Web | `R2FileStorage` (R2 Binding, Web Crypto SHA-256, traversal guard) |
| `@nicepro/runtime-node` | Node | `createKernelHttpApp`, `startNodeHttpServer` (Hono + `@hono/node-server`) |
| `@nicepro/runtime-workers` | Workers | `createWorkersKernelApp` (Hono Workers entry, 0 Node deps) |
| `@nicepro/migration` | Node | `exportMigrationBundle`, `verifyMigrationBundle`, `planMigration`, `importMigrationBundle` (checkpoint/resume + canonicalDigest + SHA-256) |
| `@nicepro/console` | Node | `FileBackedConsoleService`, `DefaultConsoleService`, `createConsoleApp` (`/console`, `/admin/*`, `nicepro.admin` scope) |
| `@nicepro/cli` | Node | `runCli`, `runCliAsync` (`config validate`, `migrate verify/plan/export/import`, `profile list/activate`, `doctor`) |
| `@nicepro/testing` | Test | `runSqlProviderContractSuite` (shared 4-engine contract test suite) |

Reference applications:
- **Minimal multi-entity template**: `applications/inventory/src/index.ts` (products, warehouses, stock + atomic anti-oversell `adjustStock` plugin).
- **Small vertical app template**: `applications/prompts/src/index.ts` (`@nicepro/app-prompts`: Prompt & Snippet Vault with template rendering + atomic `use_count`/`prompt_runs` batch).
- **Full-featured reference**: `applications/hamsternest/src/{schema,handlers-core,handlers-platform,index}.ts` (66 cloud-baseline routes + extension attachment upload, auth tokens, file uploads, RSS XML, outbox webhooks, HTTP connector).

---

## 3. Playbook: Building a New Application Pack

For a copy-pasteable starter blueprint, read [references/app-pack-template.md](./references/app-pack-template.md).

### Step 1 — Define Dual-Dialect DDL & Entities
Create `applications/<app>/src/schema.ts`:
- Provide `DDL` for both `"sqlite-family"` (covers SQLite, libSQL, D1) and `"postgres"`.
- Type conventions across dialects:
  - `boolean`: `INTEGER` (`0/1`) in `sqlite-family`, `BOOLEAN` in `postgres`.
  - `json`: `TEXT` in `sqlite-family`, `JSONB` in `postgres`.
  - `int64` / `decimal`: store as `TEXT` (decimal string) to prevent JS `Number` precision loss.
  - `instant`: ISO-8601 UTC `TEXT`; `local_datetime`: opaque wall-time `TEXT`.
- Include `deleted_at TEXT` (for `softDeleteField`) and `np_revision INTEGER NOT NULL DEFAULT 1` (for optimistic CAS `If-Match`/`ETag`).
- Export `ALL_TABLES` in **reverse foreign-key order** so test resets can `DROP TABLE IF EXISTS` cleanly on PostgreSQL.

### Step 2 — Declare Operations (Prefer Generic Templates)
Use built-in generic templates for standard CRUD — zero custom SQL needed:
- `generic.list`, `generic.get`, `generic.create`, `generic.patch` (handles missing vs `""` vs `null` + `If-Match` 409), `generic.delete` (soft delete), `generic.restore`.
- Write a `PluginHandler` ONLY for domain-specific logic:
  - Multi-table atomic writes (e.g., `inventory.adjustStock`, `inbox.triage`, `webhook.test` + `SqlOutboxEventStore`) using `services.sql.atomicBatch([...], ctx)`.
  - Deduplication with custom 409 payload (`details: { duplicate_of }`).
  - Binary/XML responses using `contentType` on `OperationResponse` (e.g., `application/rss+xml`, file downloads via `services.fileStorage`).
  - Parameter placeholder helper inside plugins:
    ```ts
    const p = (i: number) => (services.dialect === "postgres" ? `$${i}` : "?");
    const jsonExpr = (i: number) => (services.dialect === "postgres" ? `CAST($${i} AS jsonb)` : "?");
    ```
  - Always use `escapeLikePattern(q)` + `ESCAPE '\'` for `LIKE` searches.

### Step 3 — Declare Routes (Ordering Matters!)
In `RouteSpec[]`:
- Register **static subpaths BEFORE parameterized `:id` routes** (e.g., `POST /api/items/bulk-delete` and `POST /api/items/upload` MUST appear before `GET /api/items/:id`).
- Mark anonymous endpoints (such as `POST /api/login`) with `public: true` so runtimes pass an anonymous principal (`scopes: ["public"]`) instead of rejecting with 401.
- Generic CRUD templates read `req.params.id`, so use `:id` in routes backed by `generic.*`.

### Step 4 — Assemble Kernel & Mount on Node or Workers
```ts
const kernel = new ApplicationKernel({
  appId: "my-app",
  profileId: "sqlite-main",
  profileRevision: "rev-1",
  entities: MY_ENTITIES,
  operations: MY_OPERATIONS,
  routes: MY_ROUTES,
  sqlProvider,          // SqliteProvider | PostgresProvider | LibSqlProvider | D1BindingProvider | D1RestProvider
  fileStorage,          // optional: FilesystemFileStorage (Node) or R2FileStorage (Workers)
  auxiliaryConnectors,  // optional: named StandardHttpConnector instances
  plugins: { /* ... */ },
});
```
- **Node**: `createKernelHttpApp({ kernel, authVerifier })` + `startNodeHttpServer(app, port, host)` (can also mount `createConsoleApp` on the same Hono root app, see `scripts/dev-hamsternest.mjs`).
- **Cloudflare Workers**: `createWorkersKernelApp({ kernel, authVerifier })` with `D1BindingProvider` and `R2FileStorage`. Bundle with `esbuild --platform=neutral` and verify with `pnpm probe:workers` (must report `0` Node/SQLite violations).

---

## 4. Playbook: Integrating an Existing HTTP API

Use `@nicepro/connector-http` (`StandardHttpConnector`) when connecting to an existing service rather than a SQL database:
- Always specify `allowedHosts` (SSRF protection).
- Always declare `bodyFields` or `bodyPointer` allowlists (never forward arbitrary client bodies).
- Map upstream status codes explicitly (`409` with `keepFields`, `401`/`403`, `429`).
- Never forward incoming browser `Cookie` headers or untrusted `Authorization` headers.
- Use `paginateConnector` for cursor pagination (includes `maxPages` cap and duplicate-cursor loop detection).
- Default write retries are disabled (`1` attempt); never auto-replay non-idempotent writes on timeout.

---

## 5. Playbook: Cross-Database Migration, Console & CLI

### Safe Migration Workflow (Zero Data Loss)
1. **Maintenance mode**: Put source into read-only maintenance mode (`POST /admin/maintenance { enabled: true }`).
2. **Export**: `exportMigrationBundle(...)` (or `runCliAsync(["migrate", "export", ...])`) produces `manifest.json`, primary-key-sorted canonical NDJSON (recursively sorted JSON keys so SQLite TEXT and PG JSONB hash identically), attachment files with SHA-256, and `webhookReplayPolicy: "paused"`.
3. **Verify**: `verifyMigrationBundle({ bundleDir, expectedAppId })` (or `nicepro migrate verify <dir>`).
4. **Preflight plan**: `planMigration({ bundleDir, targetProvider, confirmTargetDatasetId })` (or `nicepro migrate plan ...`) verifies target reachability and explicit dataset identity without mutating target.
5. **Import with checkpoint/resume**: `importMigrationBundle({ ..., checkpointFile, resume: true })` (or `nicepro migrate import ... --checkpoint <file> --resume`). Enforces `np_migration_imports(export_id)` idempotency and verifies post-import `canonicalDigest` matches source byte-for-byte. Source DB is never modified or deleted.
6. **Controlled activation**: Diagnose target profile (`POST /admin/profiles/:id/diagnose`) → Activate with explicit `confirmDatasetId` (`POST /admin/profiles/:id/activate` or `nicepro profile activate <id> --confirm-dataset <ds> --state <file>`).

---

## 6. Verification Commands & Known Gotchas

### Standard Verification Commands
```powershell
pnpm build                                        # Compile all 18 workspace packages
pnpm typecheck                                    # Strict TS check (enforces "types": [] on Pure Web packages)
pnpm probe:workers                                # esbuild neutral bundle check (must be 0 violations)
pnpm audit:drafts                                 # Audit examples/**/*.plan.yaml drafts
pnpm test                                         # Local suite (SQLite + Miniflare D1; PG/sqld/CF shown as skipped)

# Full 4-engine local/container verification (requires Docker Desktop):
docker compose -f docker-compose.test.yml up -d --wait
$env:NICEPRO_PG_DSN = "postgres://nicepro_test:nicepro_test_password@127.0.0.1:55432/nicepro_test"
$env:NICEPRO_LIBSQL_URL = "http://127.0.0.1:18080"
pnpm test                                         # Full 4-engine suite (auto-serializes via vitest.config.ts)
docker compose -f docker-compose.test.yml down -v
```

### Real Gotchas Already Solved (Do Not Reintroduce)
1. **D1 `sqlite_version()` blocked**: Cloudflare D1's SQLite authorizer rejects `sqlite_version()`. Always use `SELECT 1 AS ok` for D1 health/describe checks.
2. **Shared PG/`sqld` parallel DDL race**: Multiple test files share one Docker PG / `sqld` DB. `vitest.config.ts` automatically sets `fileParallelism: false` when `NICEPRO_PG_DSN` or `NICEPRO_LIBSQL_URL` is set.
3. **`libsql-server` healthcheck**: The `ghcr.io/tursodatabase/libsql-server` image has no `wget` or `curl`; `docker-compose.test.yml` probes port 8080 via `bash -c "exec 3<>/dev/tcp/127.0.0.1/8080"`.
4. **Empty JSON bodies on POST/PUT/PATCH**: Runtimes read `c.req.text()` first so empty bodies (e.g., `/restore`, `/clear-done`) succeed instead of throwing 500, while malformed JSON returns 400 `VALIDATION_ERROR`.
5. **Local dev server ports & Console UX**: `pnpm start:hamsternest` defaults to `18888` (`pnpm start:prompts` to `18889`; `NICEPRO_PORT` overrides if occupied with friendly `EADDRINUSE` handling). On first start, dev scripts pre-seed/diagnose/activate the local SQLite profile and print a one-click `/console?token=...` URL (cleared from the browser address bar immediately on load).
6. **Never touch production targets**: Never point tests at production D1 databases, existing R2 buckets, or `G:\AICODE\202611_fav\data`. Always use isolated temp dirs, `docker-compose.test.yml`, or dedicated disposable cloud test resources that are deleted after testing.

### Legacy Import, Live Parity & Remote Cloud Testing
- **pnpm strict resolution in root `scripts/*.mjs`**: Load `better-sqlite3` via `createRequire(new URL("../packages/provider-sqlite/package.json", import.meta.url))` instead of bare `import "better-sqlite3"`.
- **Read-only legacy SQLite import**: Always open legacy DBs with `{ readonly: true, fileMustExist: true }`, fold unmapped legacy keys into `meta._legacy`, guard foreign keys (skip orphan child rows with explicit count), and verify post-import `canonicalDigest`.
- **Live legacy FastAPI parity**: Spawn against a fresh temp `HAMSTER_DATA_DIR` on an ephemeral port (never touch production `data/`), verify both `StandardHttpConnector` and side-by-side HTTP parity, and prove nicePro continues serving after the legacy process stops.
- **Dedicated remote Cloudflare D1/R2 testing**: Always create disposable test resources (e.g., `nicepro-isolated-test-d1`, `nicepro-isolated-test-r2`), verify `D1RestProvider` and `wrangler r2 object put/get/delete --remote` (SHA-256), and delete all temporary resources immediately afterwards. If `*.workers.dev` times out due to host network/proxy restrictions, record `NOT_RUN` honestly.
