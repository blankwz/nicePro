---
name: cockpit-studio
description: >-
  Engineering and UI runbook for apps/cockpit (nicePro Studio) multi-database workbench,
  covering 4-engine query/introspection performance optimizations, safe row mutations,
  cross-DB migration wizard, ER relation extraction, and full verification checklist.
  Activate whenever modifying apps/cockpit backend routes, studio UI, themes, CLI cockpit launch,
  or cockpit integration tests.
---

# nicePro Cockpit Studio Engineering Skill

Use this skill when developing, optimizing, debugging, or verifying `apps/cockpit` (`@nicepro/cockpit`) and its CLI launcher (`pnpm nicepro cockpit`).

## 1. Module Map

- `apps/cockpit/src/studio-engines.ts`: Multi-DB discovery, SQLite/Provider connection pools, TTL/mtime caches, single-table browse (`LIMIT + 1`), EXPLAIN, and FK + `*_id` relation extraction.
- `apps/cockpit/src/studio-mutate.ts`: 4-engine safe single-row `insert` / `update` / `delete` with `dry_run` parameterized SQL preview and `[已脱敏]` protection.
- `apps/cockpit/src/studio-migrate.ts`: 3-step cross-DB migration (`plan` Dry-Run + `execute` with dialect-native writes & post-migration parity verify).
- `apps/cockpit/src/studio.ts`: Hono `/api/projects/:id/studio/*` routes + workspace scanner (`/api/projects/nicepro-workspace-info`, `/connect-nicepro`).
- `apps/cockpit/src/index.ts`: `/api/cockpit/health`, `/api/*` gzip (>1.5 KB JSON) + `Server-Timing`, CSRF/Host guard, `--open` & `reuseRunning`.
- `apps/cockpit/public/{index.html,studio.js,tour.js,themes.css}`: Zero-dependency vanilla ES module UI (V1 Obsidian / V2 Daylight / V3 Tactical).

## 2. Hard Performance Patterns (Never Regress)

1. **Never call full-DB `inspectDataSource()` inside per-table pagination** (`browseTableOnSource`): use `tableSchemaCache` (60s TTL) + `LIMIT (limit + 1)` to compute exact `total` in ONE query on single/last pages without `SELECT COUNT(*)`.
2. **Pool handles with file/WAL `mtimeMs` invalidation**: reuse read-only SQLite `DatabaseSync` handles (evict on `mtimeMs` or `-wal` change, 60s idle `unref()`) and `SqlProvider` instances (90s idle `unref()`, evict on error). Release SQLite read handles via `invalidateStudioCaches()` before opening a write handle on Windows.
3. **Zero extra round-trips for metadata & FKs**:
   - PostgreSQL: fetch tables, size, all columns, all PKs, and all FKs in one `Promise.all` batch over `information_schema`.
   - D1 & libSQL: fetch `SELECT name, type, sql FROM sqlite_master` and parse `REFERENCES` from DDL instead of firing N extra queries.
   - SQLite: cache `listSqliteSchemaDetailed` (`PRAGMA table_info` + `foreign_key_list`) by `mtimeMs`.
4. **Frontend responsiveness**: keep bounded LRU cache (30 entries, 30s TTL, SWR >10s) + 120ms hover prefetch on sidebar tables & open tabs + `AbortController` on superseded `POST /studio/query` + single-pass `innerHTML` with container-level event delegation (never per-row closures).
5. **TypedParameter discipline**: `SqlProvider.execute` strictly requires `TypedParameter` (`{ type, value }`), never raw primitives; wrap parameters explicitly per dialect (`?` vs `$1..$n`).

## 3. Data Safety & UI Invariants

1. **Redaction boundary**: Display endpoints redact sensitive columns to `[已脱敏]`. Write endpoints (`studio-mutate.ts`) MUST ignore `[已脱敏]`; cross-DB migration (`studio-migrate.ts`) MUST read raw unredacted rows in memory and never log row contents.
2. **Write guards**: Require primary key(s) for single-row `update`/`delete` (support composite PKs), require `confirm: true` for deletes and `confirm_replace: true` for replace migrations, hard-reject HTTP API sources for SQL mutations/migrations, and obey Cloudflare D1's 100-bound-parameter-per-statement limit.
3. **UI layout checks**:
   - Keep `数据 | 结构 | SQL` flush-left (0px horizontal shift across mode switches).
   - Keep `🔒 只读` locked by default and auto-relock on table/source/view switches.
   - Use dedicated 2-column `.np-form-grid` + inline `.np-field-label` in modals (never reuse 3-column `.form-grid`), and verify visually in both V1 Dark and V2 Daylight themes.

## 4. Mandatory Verification Gate

Run after any `apps/cockpit` or CLI cockpit change (Windows PowerShell 5.1 — use `;` + `$LASTEXITCODE`, never `&&`):

```powershell
pnpm --filter @nicepro/cockpit build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @nicepro/cockpit typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @nicepro/cli build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Get-ChildItem apps/cockpit/public/*.js | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
pnpm vitest run tests/integration/cockpit-multidb.test.ts tests/integration/cockpit-pg-libsql-e2e.test.ts; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm probe:workers
```

- Always separate `[UNIT/MOCK]`, `[REAL LOCAL]`, and env-gated `[REAL BACKEND]` tests (`NICEPRO_TEST_PG_DSN` / `NICEPRO_TEST_LIBSQL_URL`).
- Never perform write/delete tests against real user Cloudflare D1/R2 resources; use isolated temp SQLite fixtures for write/migration tests and strictly read-only checks on live `http://127.0.0.1:8788`.
