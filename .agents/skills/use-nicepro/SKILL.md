---
name: use-nicepro
description: >-
  Quick-start user guide for AI Agents adopting the nicePro universal data storage &
  access framework (https://github.com/blankwz/nicePro) in new or existing projects.
  Activate when the user wants to store app data across SQLite, PostgreSQL, remote libSQL,
  or Cloudflare D1 without rewriting DB adapters, embed a zero-dependency nicePro SDK
  into another repo, scaffold a new CRUD backend, run cross-database migrations/backups,
  or safely cut over an existing web app or browser extension to nicePro.
---

# Using nicePro — AI Agent Quick-Start Skill

Use this skill whenever a user asks you to build a data-backed app, add multi-database support (**SQLite / PostgreSQL / remote libSQL / Cloudflare D1**), or migrate an existing app's storage layer using **nicePro** (`https://github.com/blankwz/nicePro`).

---

## 1. Pick the Right Integration Mode First

Before writing code, choose ONE of the 3 modes based on the user's project:

| Mode | When to Use | What You Deliver |
|---|---|---|
| **A. Standalone nicePro App** | Starting a new CRUD/tool app (notes, prompt vault, inventory, bookmarks) | `applications/<appId>/` via `pnpm nicepro init <appId>`, served by `nicepro serve` (Node/Docker) or Cloudflare Workers |
| **B. Zero-Dependency Embedded SDK** | Integrating nicePro into an **existing** external repo (e.g. a Workers app with its own Web UI & cron jobs) so the host repo does NOT depend on nicePro at runtime | Bundle Pure Web/Workers SDK (`<app>-sdk.mjs` + `<app>-sdk.d.mts`, 0 Node deps) into host `vendor/` + opt-in bridge (`NICEPRO_DATA_ENGINE=nicepro`) |
| **C. Legacy HTTP Connector** | Connecting to an existing third-party/legacy HTTP service without migrating its DB yet | `@nicepro/connector-http` (`StandardHttpConnector`) with `allowedHosts` and explicit field allowlists |

---

## 2. Mode A: Build & Run a New Standalone App (5 Steps)

```powershell
# 1. Scaffold standard app pack (dual-dialect DDL, appManifest, generic CRUD, contract test)
pnpm nicepro init <appId>

# 2. Implement entities & dual-dialect DDL in applications/<appId>/src/schema.ts
#    - sqlite-family: INTEGER (0/1) for boolean, TEXT for json/int64/decimal
#    - postgres: BOOLEAN, JSONB, TEXT for int64/decimal
#    - Include deleted_at TEXT and np_revision INTEGER NOT NULL DEFAULT 1

# 3. Export appManifest in applications/<appId>/src/index.ts
#    - Prefer generic.list/get/create/patch/delete/restore templates
#    - Write PluginHandler only for atomic multi-table writes, dedup 409, or custom search/XML/binary
#    - Register static subpaths (e.g. /api/items/bulk-delete) BEFORE parameterized :id routes

# 4. Verify build, strict types, Pure Web/Workers boundary (0 violations), and tests
pnpm build && pnpm typecheck && pnpm probe:workers && pnpm test

# 5. Initialize empty DB & start production server (includes /console, /health, /ready, /metrics, cron backup)
pnpm nicepro config validate ./nicepro.deploy.json
pnpm nicepro db init --state ./data/console-state.json --profile sqlite-local
$env:NICEPRO_ADMIN_TOKEN = "<strong-random-token>"
pnpm nicepro serve --config ./nicepro.deploy.json
```

### Generate a Typed Pure-Web Frontend Client
```powershell
pnpm nicepro gen client --app <appId> --out ./src/api-client.ts
```
Uses `@nicepro/client` (`fetch`-only, handles `ETag`/`If-Match` CAS and `Idempotency-Key`).

---

## 3. Mode B: Embed Zero-Dependency SDK into an Existing Project

Follow this pattern when the host project must build & deploy independently without `nicePro`:

1. **Bundle Pure Web/Workers SDK** (see `scripts/build-hamsternest-sdk.mjs`):
   - Bundle with `esbuild --bundle --format=esm --platform=neutral --target=es2022 --conditions=workerd,worker,browser,import`.
   - Scan output to guarantee **0** Node imports (`better-sqlite3`, `node:fs`, `node:sqlite`, `pg-native`, `provider-factory`).
   - Emit `<name>.mjs` paired with **`<name>.d.mts`** (NOT `.d.ts` — TypeScript `moduleResolution: "Bundler"` requires `.d.mts` for `.mjs`).
2. **Vendor into Host Repo**:
   - Copy `<name>.mjs` and `<name>.d.mts` into `<host>/vendor/`.
   - Create a thin bridge (e.g. `src/nicepro-bridge.ts`) gated by an explicit env flag (`NICEPRO_DATA_ENGINE=nicepro`), keeping legacy behavior as default until cutover.
   - If the host Worker has legacy `scheduled()` cron handlers touching old tables, guard them with `if (isNiceProEngineEnabled(env)) return;`.
   - When enabling `NICEPRO_DATA_ENGINE=nicepro` in host `wrangler.jsonc`, override `NICEPRO_DATA_ENGINE: "legacy"` in the host's legacy `vitest.config.ts` `miniflare.bindings` so old migration tests and new SDK tests both stay green.
3. **Legacy UI & Browser Extension Bridge Checklist**:
   - **Full lists & newest-first sort**: `generic.list` defaults to `limit=20` and `id ASC`. When legacy UIs omit `limit`/`cursor`, drain pages via cursor in the bridge, sort newest-first (`captured_at DESC` / `created_at DESC`), and return expected keys (`{ items, stats }` / `{ items, count }`).
   - **Required UI fields**: Normalize fields the frontend calls `.slice()` or `.length` on (e.g. `captured_at`, `attachments`).
   - **Extension writes & multipart uploads**: Whitelist writable fields, preserve unknown legacy fields (`source_url`, `source_person`, `published_at`) inside `meta`, strip transient flags (`force`, `no_enrich`), alias `data.item` on `POST` responses, and parse `multipart/form-data` uploads into R2/FS before patching `meta.attachments`.

---

## 4. Safe Cross-Database Migration & Live Cutover

```powershell
# Export -> Verify -> Plan -> Import (with checkpoint/resume) -> Backup
pnpm nicepro migrate export --state ./data/console-state.json --profile sqlite-local --bundle ./tmp/bundle
pnpm nicepro migrate verify ./tmp/bundle
pnpm nicepro migrate plan --state ./data/console-state.json --profile pg-main --bundle ./tmp/bundle --confirm-dataset <targetDatasetId>
pnpm nicepro migrate import --state ./data/console-state.json --profile pg-main --bundle ./tmp/bundle --checkpoint ./tmp/ckpt.json --init-schema
pnpm nicepro backup --state ./data/console-state.json --profile pg-main --out ./data/backups --keep 7
```

**Mandatory Cutover Safety Rules**:
1. **Never overwrite old production DB/R2**: Always create brand-new target DB & storage bucket; keep old DB/R2 untouched for at least 7 days plus a 1-command rollback config backup.
2. **Preserve timestamps & soft-deletes**: Read BOTH SQL columns (`captured_at`, `created_at`, `deleted_at`) and JSON `data` blobs — never silently overwrite historical timestamps with the import date.
3. **Check R2/file key prefixes**: Audit all attachment references in DB and verify whether legacy R2 uses a prefix (e.g. `files/<name>`) vs nicePro's bare `<name>` before switching traffic.
4. **Final delta & real-UI verification**: Run a final delta check against the live production source right before cutover, and verify inside the real Web UI (or an out-of-repo visual comparison page) — never rely on `/console` alone.

---

## 5. Hard Guardrails (Never Violate)

- **Zero business logic in core**: Never add app table names, routes, or business rules to `@nicepro/core` or `@nicepro/query`.
- **No plaintext secrets**: Always use `SecretRef` (`env:`, `binding:`, `secret:`). Never put passwords/tokens/DSNs in `connection`, state files, logs, or committed configs.
- **No silent degradation**: Respect provider capability matrices (`D1BindingProvider` has no interactive transactions; remote `libSQL` rejects `file:`; never fake SQL transactions over HTTP Connectors).
- **Never auto-migrate or auto-failover**: Switching active profiles always requires explicit diagnosis + `confirmDatasetId`.
