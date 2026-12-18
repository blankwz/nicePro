import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Hono } from "hono";
import type { BoundStatement, ProviderDescription, QueryResult, SqlProvider } from "@nicepro/core";

/**
 * In-memory SQLite-backed simulator for PostgreSQL & remote libSQL SqlProvider contracts.
 * Allows end-to-end verification of Cockpit's dialect-specific SQL generation ($1/$2 vs ?),
 * information_schema bulk introspection + FK extraction, EXPLAIN plans, row CRUD, and
 * cross-engine migration without requiring Docker on the host.
 */
class SimulatedPgProvider implements SqlProvider {
  readonly db: DatabaseSync;
  readonly executedSqls: string[] = [];
  batchCalls = 0;

  constructor(private readonly datasetId: string) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(`
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        price INTEGER,
        meta TEXT
      );
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id),
        qty INTEGER NOT NULL
      );
      INSERT INTO products VALUES ('prod-1', 'Mechanical Keyboard', 499, '{"tag":"hw"}');
      INSERT INTO orders VALUES ('ord-1', 'prod-1', 2);
    `);
  }

  async describe(): Promise<ProviderDescription> {
    return {
      kind: "sql",
      provider: "postgres",
      transport: "tcp",
      runtime: "node",
      version: "PostgreSQL 16.4 (simulated)",
      schemaVersion: "1",
      backendId: "sim-pg",
      datasetId: this.datasetId,
      capabilities: {
        atomicBatch: "supported",
        interactiveTransactions: "supported",
        returning: "supported",
        jsonRead: "supported",
        jsonWrite: "supported",
        optimisticConcurrency: "supported",
        cursorPagination: "supported",
        snapshotExport: "supported",
      },
    };
  }

  private translatePgToSqlite(sql: string, params: readonly { value: unknown }[]): { sql: string; args: SQLInputValue[] } {
    const args: SQLInputValue[] = [];
    const translated = sql
      .replace(/\bILIKE\b/gi, "LIKE")
      .replace(/\bJSONB\b/gi, "TEXT")
      .replace(/\$(\d+)/g, (_, idxStr) => {
        const idx = Number(idxStr) - 1;
        const raw = params[idx]?.value;
        if (raw === null || raw === undefined) args.push(null);
        else if (typeof raw === "boolean") args.push(raw ? 1 : 0);
        else if (typeof raw === "object") args.push(JSON.stringify(raw));
        else args.push(raw as SQLInputValue);
        return "?";
      });
    return { sql: translated, args };
  }

  async execute<T = Record<string, unknown>>(stmt: BoundStatement): Promise<QueryResult<T>> {
    this.executedSqls.push(stmt.sql);
    const s = stmt.sql.trim();

    if (/SELECT\s+pg_database_size/i.test(s)) {
      return { rows: [{ bytes: 65536 }] as unknown as T[], affectedRows: 0 };
    }
    if (/FROM\s+information_schema\.tables/i.test(s)) {
      const tbls = this.db
        .prepare("SELECT name AS table_name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      return { rows: tbls as unknown as T[], affectedRows: 0 };
    }
    if (/FROM\s+information_schema\.columns/i.test(s)) {
      const filterTable = stmt.params[0]?.value ? String(stmt.params[0].value) : null;
      const tbls = (
        filterTable
          ? [{ name: filterTable }]
          : (this.db
              .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
              .all() as Array<{ name: string }>)
      );
      const out: Array<Record<string, unknown>> = [];
      for (const t of tbls) {
        const info = this.db.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{
          name: string;
          type: string;
          notnull: number;
        }>;
        for (const c of info) {
          out.push({
            table_name: t.name,
            column_name: c.name,
            data_type: c.type || "text",
            is_nullable: c.notnull ? "NO" : "YES",
          });
        }
      }
      return { rows: out as unknown as T[], affectedRows: 0 };
    }
    if (/constraint_type\s*=\s*'PRIMARY KEY'/i.test(s)) {
      const filterTable = stmt.params[0]?.value ? String(stmt.params[0].value) : null;
      const tbls = filterTable
        ? [{ name: filterTable }]
        : (this.db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name: string }>);
      const out: Array<Record<string, unknown>> = [];
      for (const t of tbls) {
        const info = this.db.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{ name: string; pk: number }>;
        for (const c of info) {
          if (c.pk > 0) out.push({ table_name: t.name, column_name: c.name });
        }
      }
      return { rows: out as unknown as T[], affectedRows: 0 };
    }
    if (/constraint_type\s*=\s*'FOREIGN KEY'/i.test(s)) {
      const tbls = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>;
      const out: Array<Record<string, unknown>> = [];
      for (const t of tbls) {
        const fks = this.db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all() as Array<{
          from: string;
          table: string;
          to: string;
        }>;
        for (const fk of fks) {
          out.push({
            from_table: t.name,
            from_column: fk.from,
            to_table: fk.table,
            to_column: fk.to || "id",
          });
        }
      }
      return { rows: out as unknown as T[], affectedRows: 0 };
    }
    if (/^EXPLAIN\s*\(FORMAT TEXT\)/i.test(s)) {
      const inner = s.replace(/^EXPLAIN\s*\(FORMAT TEXT\)\s*/i, "");
      const hasPkWhere = /\bWHERE\s+["`]?id["`]?\s*=/i.test(inner);
      return {
        rows: [
          {
            "QUERY PLAN": hasPkWhere
              ? "Index Scan using products_pkey on products  (cost=0.15..8.17 rows=1 width=64)"
              : "Seq Scan on products  (cost=0.00..12.50 rows=250 width=64)",
          },
        ] as unknown as T[],
        affectedRows: 0,
      };
    }

    const { sql, args } = this.translatePgToSqlite(s, stmt.params);
    if (/^(SELECT|WITH|PRAGMA)/i.test(sql)) {
      const rows = this.db.prepare(sql).all(...args);
      return { rows: rows as unknown as T[], affectedRows: 0 };
    }
    const info = this.db.prepare(sql).run(...args);
    return { rows: [], affectedRows: Number(info.changes ?? 0) };
  }

  async atomicBatch<T = Record<string, unknown>>(statements: readonly BoundStatement[]): Promise<QueryResult<T>[]> {
    this.batchCalls++;
    this.db.exec("BEGIN");
    try {
      const results: QueryResult<T>[] = [];
      for (const st of statements) {
        results.push(await this.execute<T>(st));
      }
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  async close(): Promise<void> {
    // Keep in-memory state alive across calls within the test run; explicitly closed in afterAll
  }

  destroy(): void {
    this.db.close();
  }
}

class SimulatedLibSqlProvider implements SqlProvider {
  readonly db: DatabaseSync;
  batchCalls = 0;

  constructor(private readonly datasetId: string) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(`
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        price INTEGER,
        meta TEXT
      );
      CREATE TABLE orders (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id),
        qty INTEGER NOT NULL
      );
      INSERT INTO products VALUES ('prod-1', 'Mechanical Keyboard', 499, '{"tag":"hw"}');
    `);
  }

  async describe(): Promise<ProviderDescription> {
    return {
      kind: "sql",
      provider: "libsql",
      transport: "http-remote",
      runtime: "node",
      version: "sqld 0.24 (simulated)",
      schemaVersion: "1",
      backendId: "sim-libsql",
      datasetId: this.datasetId,
      capabilities: {
        atomicBatch: "supported",
        interactiveTransactions: "unverified",
        returning: "supported",
        jsonRead: "supported",
        jsonWrite: "supported",
        optimisticConcurrency: "supported",
        cursorPagination: "supported",
        snapshotExport: "supported",
      },
    };
  }

  private mapParams(params: readonly { value: unknown }[]): SQLInputValue[] {
    return params.map((p) => {
      const v = p.value;
      if (v === null || v === undefined) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "object") return JSON.stringify(v);
      return v as SQLInputValue;
    });
  }

  async execute<T = Record<string, unknown>>(stmt: BoundStatement): Promise<QueryResult<T>> {
    const s = stmt.sql.trim();
    const args = this.mapParams(stmt.params);
    if (/^(SELECT|WITH|PRAGMA|EXPLAIN)/i.test(s)) {
      const rows = this.db.prepare(s).all(...args);
      return { rows: rows as unknown as T[], affectedRows: 0 };
    }
    const info = this.db.prepare(s).run(...args);
    return { rows: [], affectedRows: Number(info.changes ?? 0) };
  }

  async atomicBatch<T = Record<string, unknown>>(statements: readonly BoundStatement[]): Promise<QueryResult<T>[]> {
    this.batchCalls++;
    this.db.exec("BEGIN");
    try {
      const out: QueryResult<T>[] = [];
      for (const st of statements) out.push(await this.execute<T>(st));
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  async close(): Promise<void> {}

  destroy(): void {
    this.db.close();
  }
}

let simPg: SimulatedPgProvider;
let simLibSql: SimulatedLibSqlProvider;

vi.mock("@nicepro/provider-factory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@nicepro/provider-factory")>();
  return {
    ...actual,
    createSqlProviderFromProfile: vi.fn(async (spec: { provider: string; datasetId: string }, resolver: unknown) => {
      if (spec.provider === "postgres" && simPg) return simPg;
      if (spec.provider === "libsql" && simLibSql) return simLibSql;
      return actual.createSqlProviderFromProfile(spec as never, resolver as never);
    }),
  };
});

describe("Cockpit [UNIT/MOCK]: PostgreSQL & remote libSQL full Studio E2E (inspect, FK, EXPLAIN, CRUD, cross-DB migrate)", () => {
  let tmpHome = "";
  let sqlitePath = "";

  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-cockpit-pg-libsql-"));
    process.env.CF_COCKPIT_HOME = tmpHome;
    process.env.NICEPRO_TEST_SIM_PG_DSN = "postgres://tester:pass@127.0.0.1:5432/simdb";

    simPg = new SimulatedPgProvider("ds-e2e");
    simLibSql = new SimulatedLibSqlProvider("ds-e2e");

    sqlitePath = path.join(tmpHome, "local.sqlite");
    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE products (id TEXT PRIMARY KEY, name TEXT NOT NULL, price INTEGER, meta TEXT);
      INSERT INTO products VALUES ('prod-1', 'Mechanical Keyboard', 499, '{"tag":"hw"}');
      INSERT INTO products VALUES ('prod-2', 'USB-C Hub', 199, '{"tag":"acc"}');
    `);
    db.close();
  });

  afterAll(async () => {
    const { closeAllStudioPools } = await import("../../apps/cockpit/src/studio-engines.js");
    closeAllStudioPools();
    simPg?.destroy();
    simLibSql?.destroy();
    delete process.env.CF_COCKPIT_HOME;
    delete process.env.NICEPRO_TEST_SIM_PG_DSN;
    if (tmpHome && fs.existsSync(tmpHome)) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("verifies PG & libSQL bulk introspection, FK extraction, EXPLAIN, parameterized row CRUD, and SQLite -> PG -> libSQL migration", async () => {
    const store = await import("../../apps/cockpit/src/store.js");
    const { registerStudioRoutes } = await import("../../apps/cockpit/src/studio.js");

    store.saveProjects([
      {
        id: "shop-multidb",
        name: "Shop Multi-DB",
        description: "SQLite + PostgreSQL + libSQL E2E",
        worker_name: "",
        d1_id: "",
        d1_name: "",
        r2_bucket: "",
        r2_prefix: "",
        local_worker_dir: "",
        local_files_dir: "",
        local_sqlite_path: sqlitePath,
        db_sources: [
          {
            id: "pg-main",
            label: "PostgreSQL 主库",
            provider: "postgres",
            dataset_id: "ds-e2e",
            connection: { sslMode: "disable" },
            secret_refs: { connectionString: "env:NICEPRO_TEST_SIM_PG_DSN" },
          },
          {
            id: "libsql-edge",
            label: "libSQL 边缘库",
            provider: "libsql",
            dataset_id: "ds-e2e",
            connection: { url: "http://127.0.0.1:18080" },
          },
        ],
        custom_domain: "",
        updated_at: new Date().toISOString(),
      },
    ]);

    const app = new Hono();
    registerStudioRoutes(app);

    // 1. Inspect PostgreSQL: bulk schema + FK extraction (orders.product_id -> products.id)
    const pgIns = (await (
      await app.request(`/api/projects/shop-multidb/studio/source/${encodeURIComponent("manual:pg-main")}/inspect`)
    ).json()) as any;
    expect(pgIns.ok).toBe(true);
    expect(pgIns.source.status).toBe("online");
    expect(pgIns.source.size_bytes).toBe(65536);
    expect(pgIns.source.tables.map((t: any) => t.name)).toEqual(["orders", "products"]);
    expect(pgIns.source.relations).toContainEqual({
      from_table: "orders",
      from_column: "product_id",
      to_table: "products",
      to_column: "id",
      source: "foreign_key",
    });

    // 2. Inspect remote libSQL: sqlite_master DDL FK parsing (0 extra calls)
    const libIns = (await (
      await app.request(`/api/projects/shop-multidb/studio/source/${encodeURIComponent("manual:libsql-edge")}/inspect`)
    ).json()) as any;
    expect(libIns.ok).toBe(true);
    expect(libIns.source.status).toBe("online");
    expect(libIns.source.relations).toContainEqual({
      from_table: "orders",
      from_column: "product_id",
      to_table: "products",
      to_column: "id",
      source: "foreign_key",
    });

    // 3. EXPLAIN on PostgreSQL (Index Scan vs Seq Scan) & libSQL (EXPLAIN QUERY PLAN)
    const pgExpIdx = (await (
      await app.request("/api/projects/shop-multidb/studio/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: "manual:pg-main", sql: "SELECT * FROM products WHERE id = 'prod-1'" }),
      })
    ).json()) as any;
    expect(pgExpIdx.plan.dialect).toBe("postgres");
    expect(pgExpIdx.plan.verdict).toBe("index");

    const pgExpSeq = (await (
      await app.request("/api/projects/shop-multidb/studio/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: "manual:pg-main", sql: "SELECT * FROM products WHERE name = 'x'" }),
      })
    ).json()) as any;
    expect(pgExpSeq.plan.verdict).toBe("full_scan");

    const libExp = (await (
      await app.request("/api/projects/shop-multidb/studio/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_id: "manual:libsql-edge", sql: "SELECT * FROM products WHERE id = 'prod-1'" }),
      })
    ).json()) as any;
    expect(libExp.plan.dialect).toBe("sqlite-family");
    expect(libExp.plan.uses_index).toBe(true);

    // 4. PostgreSQL parameterized row INSERT / UPDATE / DELETE ($1, $2 placeholders)
    const pgInsertPreview = (await (
      await app.request("/api/projects/shop-multidb/studio/row/insert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_id: "manual:pg-main",
          table: "products",
          values: { id: "prod-pg", name: "PG Mouse", price: "299" },
          dry_run: true,
        }),
      })
    ).json()) as any;
    expect(pgInsertPreview.dialect).toBe("postgres");
    expect(pgInsertPreview.sql).toContain("$1, $2, $3");

    const pgInsert = (await (
      await app.request("/api/projects/shop-multidb/studio/row/insert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_id: "manual:pg-main",
          table: "products",
          values: { id: "prod-pg", name: "PG Mouse", price: "299" },
        }),
      })
    ).json()) as any;
    expect(pgInsert.affected_rows).toBe(1);

    const pgUpdate = (await (
      await app.request("/api/projects/shop-multidb/studio/row/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_id: "manual:pg-main",
          table: "products",
          pk: { id: "prod-pg" },
          changes: { price: "350" },
        }),
      })
    ).json()) as any;
    expect(pgUpdate.affected_rows).toBe(1);
    expect(pgUpdate.sql).toContain('SET "price" = $1 WHERE "id" = $2');

    const pgDelete = (await (
      await app.request("/api/projects/shop-multidb/studio/row/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_id: "manual:pg-main",
          table: "products",
          pk: { id: "prod-pg" },
          confirm: true,
        }),
      })
    ).json()) as any;
    expect(pgDelete.affected_rows).toBe(1);

    // 5. Cross-DB Migration: SQLite (2 products) -> PostgreSQL (1 product) -> libSQL (1 product)
    const migToPg = (await (
      await app.request("/api/projects/shop-multidb/studio/migrate/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_id: "sqlite:local",
          target_id: "manual:pg-main",
          tables: ["products"],
          mode: "upsert",
        }),
      })
    ).json()) as any;
    expect(migToPg.ok).toBe(true);
    expect(migToPg.report.overall_parity_ok).toBe(true);
    expect(simPg.batchCalls).toBeGreaterThanOrEqual(1);

    const migToLibSql = (await (
      await app.request("/api/projects/shop-multidb/studio/migrate/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_id: "manual:pg-main",
          target_id: "manual:libsql-edge",
          tables: ["products", "orders"],
          mode: "upsert",
        }),
      })
    ).json()) as any;
    expect(migToLibSql.ok).toBe(true);
    expect(migToLibSql.report.overall_parity_ok).toBe(true);
    expect(simLibSql.batchCalls).toBeGreaterThanOrEqual(1);

    // 6. Three-way comparison across SQLite + PostgreSQL + libSQL should show products consistent (2 === 2 === 2)
    const cmp = (await (await app.request("/api/projects/shop-multidb/studio/compare?refresh=1")).json()) as any;
    const prodCmp = cmp.tables.find((t: any) => t.name === "products");
    expect(prodCmp.counts["sqlite:local"]).toBe(2);
    expect(prodCmp.counts["manual:pg-main"]).toBe(2);
    expect(prodCmp.counts["manual:libsql-edge"]).toBe(2);
    expect(prodCmp.consistent).toBe(true);
  });
});

describe("Cockpit [REAL LOCAL]: health probe & already-running instance reuse", () => {
  it("detects an already-running Cockpit instance on the same port cleanly instead of crashing", async () => {
    const { startCockpitServer } = await import("../../apps/cockpit/src/index.js");
    const first = await startCockpitServer({ port: 18794, open: false });
    try {
      expect(first.alreadyRunning).toBe(false);
      const healthRes = await fetch(`${first.url}/api/cockpit/health`);
      const health = (await healthRes.json()) as { ok: boolean; service: string; port: number };
      expect(health).toEqual({ ok: true, service: "nicepro-cockpit", port: 18794 });

      const second = await startCockpitServer({ port: 18794, open: false, reuseRunning: true });
      expect(second.alreadyRunning).toBe(true);
      expect(second.url).toBe(first.url);
      await second.close();
    } finally {
      await first.close();
    }
  });
});

// Env-gated REAL PostgreSQL / Remote libSQL verification (explicitly skipped when no local server is configured)
const REAL_PG_DSN = process.env.NICEPRO_TEST_PG_DSN?.trim();
const REAL_LIBSQL_URL = process.env.NICEPRO_TEST_LIBSQL_URL?.trim();

describe("Cockpit [REAL BACKEND]: env-gated live PostgreSQL / libSQL smoke", () => {
  it.skipIf(!REAL_PG_DSN)("connects to real PostgreSQL via NICEPRO_TEST_PG_DSN", async () => {
    const { createSqlProviderFromProfile } = await vi.importActual<typeof import("@nicepro/provider-factory")>(
      "@nicepro/provider-factory"
    );
    const { DefaultSecretResolver } = await import("@nicepro/config");
    const provider = await createSqlProviderFromProfile(
      {
        id: "real-pg",
        appId: "cockpit-e2e",
        kind: "sql",
        provider: "postgres",
        datasetId: "real-pg-test",
        secretRefs: { connectionString: "env:NICEPRO_TEST_PG_DSN" },
      },
      new DefaultSecretResolver({ env: process.env })
    );
    try {
      const desc = await provider.describe();
      expect(desc.provider).toBe("postgres");
    } finally {
      await provider.close();
    }
  });

  it.skipIf(!REAL_LIBSQL_URL)("connects to real remote libSQL via NICEPRO_TEST_LIBSQL_URL", async () => {
    const { createSqlProviderFromProfile } = await vi.importActual<typeof import("@nicepro/provider-factory")>(
      "@nicepro/provider-factory"
    );
    const { DefaultSecretResolver } = await import("@nicepro/config");
    const provider = await createSqlProviderFromProfile(
      {
        id: "real-libsql",
        appId: "cockpit-e2e",
        kind: "sql",
        provider: "libsql",
        datasetId: "real-libsql-test",
        connection: { url: REAL_LIBSQL_URL! },
      },
      new DefaultSecretResolver({ env: process.env })
    );
    try {
      const desc = await provider.describe();
      expect(desc.provider).toBe("libsql");
      expect(desc.transport).toBe("http-remote");
    } finally {
      await provider.close();
    }
  });
});
