import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MINIMUM_COMMON_SQL_CAPABILITIES,
  NiceProError,
  assertCapabilitiesSupported,
  type ExecutionContext,
  type SqlProvider,
} from "@nicepro/core";
import {
  ApplicationKernel,
  type EntityDefinition,
  type OperationSpec,
  type SqlDialectFamily,
} from "@nicepro/query";

export interface ContractProviderFixture {
  readonly provider: SqlProvider;
  readonly dialect: SqlDialectFamily;
  cleanup(): Promise<void>;
}

const CONTRACT_ENTITY: EntityDefinition = {
  name: "records",
  table: "np_contract_records",
  primaryKey: "id",
  softDeleteField: "deleted_at",
  revisionColumn: "np_revision",
  fields: {
    id: { name: "id", type: "id", generated: "uuid", writable: false },
    code: { name: "code", type: "text", required: true, unique: true },
    title: { name: "title", type: "text", required: true },
    note: { name: "note", type: "text", nullable: true, defaultValue: null },
    flag: { name: "flag", type: "boolean", defaultValue: false },
    big_num: { name: "big_num", type: "int64", defaultValue: "0" },
    amount: { name: "amount", type: "decimal", defaultValue: "0.00" },
    meta: { name: "meta", type: "json", defaultValue: {} },
    created_at: { name: "created_at", type: "instant", generated: "now", writable: false },
    updated_at: { name: "updated_at", type: "instant", generated: "now", writable: false },
    deleted_at: { name: "deleted_at", type: "instant", nullable: true, defaultValue: null, writable: false },
  },
};

const CONTRACT_OPS: Readonly<Record<string, OperationSpec>> = {
  "record.list": { id: "record.list", template: "generic.list", entity: "records", scopesAny: ["read"] },
  "record.get": { id: "record.get", template: "generic.get", entity: "records", scopesAny: ["read"] },
  "record.create": { id: "record.create", template: "generic.create", entity: "records", scopesAny: ["write"] },
  "record.patch": {
    id: "record.patch",
    template: "generic.patch",
    entity: "records",
    scopesAny: ["write"],
    requires: ["compareAndSwap"],
  },
  "record.delete": { id: "record.delete", template: "generic.delete", entity: "records", scopesAny: ["write"] },
  "record.restore": { id: "record.restore", template: "generic.restore", entity: "records", scopesAny: ["write"] },
};

function makeCtx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    appId: overrides.appId ?? "contract-app",
    profileId: overrides.profileId ?? "contract-profile",
    profileRevision: overrides.profileRevision ?? "rev-1",
    requestId: overrides.requestId ?? "req-1",
    principal: overrides.principal ?? { id: "tester", scopes: ["read", "write"] },
    signal: overrides.signal ?? new AbortController().signal,
  };
}

/**
 * Shared SQL Provider contract test suite run identically across SQLite, PostgreSQL,
 * remote libSQL, and D1. Never relax assertions for a specific backend.
 */
export interface ContractSuiteOptions {
  /**
   * When set, the suite is still registered but reported as skipped (NOT_RUN) with this reason,
   * instead of silently disappearing from the report (e.g. missing real-backend env vars).
   */
  readonly notRunReason?: string;
}

export function runSqlProviderContractSuite(
  suiteName: string,
  createFixture: () => Promise<ContractProviderFixture>,
  options: ContractSuiteOptions = {},
): void {
  const notRun = options.notRunReason;
  const title = notRun ? `SQL Provider Contract: ${suiteName} [NOT_RUN: ${notRun}]` : `SQL Provider Contract: ${suiteName}`;
  describe.skipIf(Boolean(notRun))(title, () => {
    let fixture: ContractProviderFixture;
    let kernel: ApplicationKernel;

    beforeAll(async () => {
      fixture = await createFixture();
      const ddl =
        fixture.dialect === "postgres"
          ? `CREATE TABLE IF NOT EXISTS np_contract_records (
              id TEXT PRIMARY KEY,
              code TEXT NOT NULL UNIQUE,
              title TEXT NOT NULL,
              note TEXT,
              flag BOOLEAN NOT NULL DEFAULT FALSE,
              big_num TEXT NOT NULL DEFAULT '0',
              amount TEXT NOT NULL DEFAULT '0.00',
              meta JSONB NOT NULL DEFAULT '{}'::jsonb,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              deleted_at TEXT,
              np_revision INTEGER NOT NULL DEFAULT 1
            )`
          : `CREATE TABLE IF NOT EXISTS np_contract_records (
              id TEXT PRIMARY KEY,
              code TEXT NOT NULL UNIQUE,
              title TEXT NOT NULL,
              note TEXT,
              flag INTEGER NOT NULL DEFAULT 0,
              big_num TEXT NOT NULL DEFAULT '0',
              amount TEXT NOT NULL DEFAULT '0.00',
              meta TEXT NOT NULL DEFAULT '{}',
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              deleted_at TEXT,
              np_revision INTEGER NOT NULL DEFAULT 1
            )`;
      await fixture.provider.execute(
        { sql: ddl, params: [], operationId: "contract.init", readOnly: false },
        makeCtx(),
      );
      kernel = new ApplicationKernel({
        appId: "contract-app",
        profileId: "contract-profile",
        profileRevision: "rev-1",
        entities: { records: CONTRACT_ENTITY },
        operations: CONTRACT_OPS,
        routes: [],
        sqlProvider: fixture.provider,
      });
    });

    afterAll(async () => {
      if (fixture) {
        await fixture.cleanup();
      }
    });

    it("declares minimum common SQL capabilities as supported", async () => {
      const desc = await fixture.provider.describe();
      expect(desc.kind).toBe("sql");
      expect(() =>
        assertCapabilitiesSupported(MINIMUM_COMMON_SQL_CAPABILITIES, desc.capabilities, suiteName),
      ).not.toThrow();
    });

    it("preserves Unicode, quotes, empty string, null, boolean, JSON, int64, decimal, and instant", async () => {
      const created = await kernel.executeOperation(
        "record.create",
        {
          body: {
            code: "UNI-01",
            title: `中文 'single' "double" 100%_test\\slash`,
            note: "",
            flag: true,
            big_num: "9007199254740993",
            amount: "1234567890.123456",
            meta: { nested: [1, "a", null], keepUnknown: true },
          },
        },
        makeCtx(),
      );
      expect(created.status).toBe(201);
      const rec = created.data as Record<string, unknown>;
      expect(rec.title).toBe(`中文 'single' "double" 100%_test\\slash`);
      expect(rec.note).toBe("");
      expect(rec.flag).toBe(true);
      expect(rec.big_num).toBe("9007199254740993");
      expect(rec.amount).toBe("1234567890.123456");
      expect(rec.meta).toEqual({ nested: [1, "a", null], keepUnknown: true });
      expect(rec.np_revision).toBe(1);
    });

    it("enforces unique constraints as CONSTRAINT and distinguishes PATCH missing vs empty vs null", async () => {
      await expect(
        kernel.executeOperation(
          "record.create",
          { body: { code: "UNI-01", title: "duplicate" } },
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "CONSTRAINT" });

      const c2 = await kernel.executeOperation(
        "record.create",
        { body: { code: "PATCH-01", title: "Original", note: "keep-me" } },
        makeCtx(),
      );
      const rec = c2.data as Record<string, unknown>;
      const id = String(rec.id);

      // Missing `note` must NOT clear `note`
      const p1 = await kernel.executeOperation(
        "record.patch",
        { params: { id }, body: { title: "Updated" }, ifMatch: `"1"` },
        makeCtx(),
      );
      expect((p1.data as Record<string, unknown>).note).toBe("keep-me");
      expect((p1.data as Record<string, unknown>).np_revision).toBe(2);

      // Explicit `null` clears nullable `note`
      const p2 = await kernel.executeOperation(
        "record.patch",
        { params: { id }, body: { note: null }, ifMatch: `"2"` },
        makeCtx(),
      );
      expect((p2.data as Record<string, unknown>).note).toBeNull();
      expect((p2.data as Record<string, unknown>).np_revision).toBe(3);

      // Stale If-Match triggers CONFLICT (409)
      await expect(
        kernel.executeOperation(
          "record.patch",
          { params: { id }, body: { title: "Stale" }, ifMatch: `"2"` },
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("enforces field write protection, scopes, soft delete/restore, LIKE escaping, and cursor isolation", async () => {
      // Scope denied
      await expect(
        kernel.executeOperation(
          "record.create",
          { body: { code: "SCOPE-01", title: "Denied" } },
          makeCtx({ principal: { id: "reader", scopes: ["read"] } }),
        ),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      // Read-only field rejected
      await expect(
        kernel.executeOperation(
          "record.create",
          { body: { id: "forged-id", code: "RO-01", title: "Bad" } },
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Soft delete and restore
      const c = await kernel.executeOperation(
        "record.create",
        { body: { code: "DEL-01", title: "ToDelete" } },
        makeCtx(),
      );
      const id = String((c.data as Record<string, unknown>).id);
      await kernel.executeOperation("record.delete", { params: { id } }, makeCtx());
      await expect(
        kernel.executeOperation("record.get", { params: { id } }, makeCtx()),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      await kernel.executeOperation("record.restore", { params: { id } }, makeCtx());
      const restored = await kernel.executeOperation("record.get", { params: { id } }, makeCtx());
      expect((restored.data as Record<string, unknown>).code).toBe("DEL-01");

      // LIKE escaping: searching for literal `100%_test\slash` matches only UNI-01
      const likeRes = await kernel.executeOperation(
        "record.list",
        { query: { "filter.title.contains": "100%_test\\slash" } },
        makeCtx(),
      );
      const likeItems = (likeRes.data as { items: Array<Record<string, unknown>> }).items;
      expect(likeItems.length).toBe(1);
      expect(likeItems[0]!.code).toBe("UNI-01");

      // Pagination & cursor profileRevision isolation
      const page1 = await kernel.executeOperation(
        "record.list",
        { query: { limit: "1", sort: "code" } },
        makeCtx(),
      );
      const cursor = (page1.data as { nextCursor: string | null }).nextCursor;
      expect(cursor).toBeTruthy();

      await expect(
        kernel.executeOperation(
          "record.list",
          { query: { limit: "1", sort: "code", cursor: cursor! } },
          makeCtx({ profileRevision: "rev-2" }),
        ),
      ).rejects.toBeInstanceOf(NiceProError);
    });

    it("rolls back entire atomicBatch on mid-batch constraint failure (zero partial commit)", async () => {
      const p = (idx: number) => (fixture.dialect === "postgres" ? `$${idx}` : "?");
      const now = new Date().toISOString();
      const insertSql =
        fixture.dialect === "postgres"
          ? `INSERT INTO np_contract_records (id, code, title, created_at, updated_at, np_revision) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}, 1)`
          : `INSERT INTO np_contract_records (id, code, title, created_at, updated_at, np_revision) VALUES (?, ?, ?, ?, ?, 1)`;

      await expect(
        fixture.provider.atomicBatch(
          [
            {
              sql: insertSql,
              params: [
                { type: "id", value: "batch-ok-1" },
                { type: "text", value: "BATCH-ROLLBACK-1" },
                { type: "text", value: "Should Rollback" },
                { type: "instant", value: now },
                { type: "instant", value: now },
              ],
              operationId: "batch.step1",
              readOnly: false,
            },
            {
              // Duplicate code UNI-01 forces mid-batch UNIQUE constraint failure
              sql: insertSql,
              params: [
                { type: "id", value: "batch-fail-2" },
                { type: "text", value: "UNI-01" },
                { type: "text", value: "Duplicate Fail" },
                { type: "instant", value: now },
                { type: "instant", value: now },
              ],
              operationId: "batch.step2",
              readOnly: false,
            },
          ],
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "CONSTRAINT" });

      // Verify step 1 was rolled back and does NOT exist
      const checkSql =
        fixture.dialect === "postgres"
          ? `SELECT id FROM np_contract_records WHERE id = $1`
          : `SELECT id FROM np_contract_records WHERE id = ?`;
      const check = await fixture.provider.execute(
        {
          sql: checkSql,
          params: [{ type: "id", value: "batch-ok-1" }],
          operationId: "batch.verify",
          readOnly: true,
        },
        makeCtx(),
      );
      expect(check.rows.length).toBe(0);
    });
  });
}
