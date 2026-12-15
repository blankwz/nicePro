import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { Client as LibSqlClient } from "@libsql/client";
import { NiceProError, type ExecutionContext } from "@nicepro/core";
import { PostgresProvider, mapPostgresError } from "@nicepro/provider-postgres";
import { LibSqlProvider, mapLibSqlError } from "@nicepro/provider-libsql";
import { runSqlProviderContractSuite } from "@nicepro/testing";

function makeCtx(): ExecutionContext {
  return {
    appId: "p2-test",
    profileId: "p2-profile",
    profileRevision: "rev-1",
    requestId: "req-p2",
    principal: { id: "tester", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

describe("P2 [UNIT/MOCK]: PostgreSQL pinned-client transactions & error mapping", () => {
  it("pins atomicBatch to ONE PoolClient and rolls back on mid-batch error before releasing", async () => {
    const queries: string[] = [];
    let released = false;

    const fakeClient = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FAIL_STMT")) {
          const err = new Error("duplicate key value violates unique constraint") as Error & { code: string };
          err.code = "23505";
          throw err;
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(() => {
        released = true;
      }),
    } as unknown as PoolClient;

    const fakePool = {
      connect: vi.fn(async () => fakeClient),
      query: vi.fn(),
      end: vi.fn(async () => {}),
    } as unknown as Pool;

    const provider = new PostgresProvider({
      connectionString: "postgres://user:secretPass@127.0.0.1:55432/nicepro_test",
      pool: fakePool,
    });

    await expect(
      provider.atomicBatch(
        [
          { sql: "INSERT INTO t VALUES ($1)", params: [{ type: "text", value: "ok" }], operationId: "op.1", readOnly: false },
          { sql: "INSERT INTO t VALUES ($1) -- FAIL_STMT", params: [{ type: "text", value: "dup" }], operationId: "op.2", readOnly: false },
        ],
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "CONSTRAINT" });

    expect(fakePool.connect).toHaveBeenCalledTimes(1);
    expect(queries[0]).toBe("BEGIN");
    expect(queries[queries.length - 1]).toBe("ROLLBACK");
    expect(released).toBe(true);
    await provider.close();
  });

  it("maps SQLSTATE codes and redacts DSN secrets in error messages", () => {
    const connErr = mapPostgresError(
      new Error("connect ECONNREFUSED postgres://admin:TopSecret99@db.local:5432/app"),
    );
    expect(connErr.code).toBe("UNAVAILABLE");
    expect(connErr.message).not.toContain("TopSecret99");
    expect(connErr.message).toContain("[REDACTED]");

    const timeoutErr = mapPostgresError(Object.assign(new Error("canceling statement"), { code: "57014" }));
    expect(timeoutErr.code).toBe("TIMEOUT");
    expect(timeoutErr.retryable).toBe(false);
  });
});

describe("P2 [UNIT/MOCK]: remote libSQL URL enforcement, batch mode & error mapping", () => {
  it("hard-rejects file: and :memory: URLs so remote libSQL cannot silently degrade", () => {
    expect(() => new LibSqlProvider({ url: "file:./local.db" })).toThrowError(NiceProError);
    expect(() => new LibSqlProvider({ url: ":memory:" })).toThrowError(NiceProError);
  });

  it("uses client.batch with write mode and normalizes rows/metadata", async () => {
    const batchMock = vi.fn(async () => [
      { columns: ["id"], rows: [["r1"]], rowsAffected: 1, lastInsertRowid: 1n },
    ]);
    const fakeClient = {
      execute: vi.fn(async () => ({ columns: ["version"], rows: [["3.45.0"]], rowsAffected: 0 })),
      batch: batchMock,
      close: vi.fn(),
    } as unknown as LibSqlClient;

    const provider = new LibSqlProvider({
      url: "http://127.0.0.1:18080",
      authToken: "secret-token",
      batchMode: "write",
      client: fakeClient,
    });

    const desc = await provider.describe();
    expect(desc.provider).toBe("libsql");
    expect(desc.transport).toBe("http-remote");
    expect(desc.capabilities.atomicBatch).toBe("supported");
    expect(desc.capabilities.interactiveTransactions).toBe("unverified");

    const results = await provider.atomicBatch(
      [{ sql: "INSERT INTO t VALUES (?)", params: [{ type: "boolean", value: true }], operationId: "op.1", readOnly: false }],
      makeCtx(),
    );
    expect(batchMock).toHaveBeenCalledWith([{ sql: "INSERT INTO t VALUES (?)", args: [1] }], "write");
    expect(results[0]!.affectedRows).toBe(1);
    expect(results[0]!.rows).toEqual([{ id: "r1" }]);

    const mapped = mapLibSqlError(new Error("UNIQUE constraint failed: t.code"));
    expect(mapped.code).toBe("CONSTRAINT");
    await provider.close();
  });
});

// REAL BACKEND CONTRACT TESTS (executed when isolated Docker PG / sqld env vars are provided).
// When env vars are missing the suites are reported as skipped (NOT_RUN), never silently dropped.
const pgDsn = process.env.NICEPRO_PG_DSN;
runSqlProviderContractSuite(
  "PostgreSQL (REAL tcp)",
  async () => {
    const provider = new PostgresProvider({ connectionString: pgDsn!, backendId: "pg-docker-isolated" });
    return {
      provider,
      dialect: "postgres",
      cleanup: async () => {
        await provider.execute(
          { sql: "DROP TABLE IF EXISTS np_contract_records", params: [], operationId: "cleanup", readOnly: false },
          makeCtx(),
        );
        await provider.close();
      },
    };
  },
  pgDsn ? {} : { notRunReason: "NICEPRO_PG_DSN unset" },
);

const libsqlUrl = process.env.NICEPRO_LIBSQL_URL;
runSqlProviderContractSuite(
  "libSQL (REAL remote sqld)",
  async () => {
    const provider = new LibSqlProvider({
      url: libsqlUrl!,
      ...(process.env.NICEPRO_LIBSQL_AUTH_TOKEN ? { authToken: process.env.NICEPRO_LIBSQL_AUTH_TOKEN } : {}),
      backendId: "libsql-sqld-isolated",
    });
    return {
      provider,
      dialect: "sqlite-family",
      cleanup: async () => {
        await provider.execute(
          { sql: "DROP TABLE IF EXISTS np_contract_records", params: [], operationId: "cleanup", readOnly: false },
          makeCtx(),
        );
        await provider.close();
      },
    };
  },
  libsqlUrl ? {} : { notRunReason: "NICEPRO_LIBSQL_URL unset" },
);
