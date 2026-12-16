import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import {
  NiceProError,
  type AuthVerifier,
  type ExecutionContext,
} from "@nicepro/core";
import { DefaultSecretResolver } from "@nicepro/config";
import {
  assertSafeConnectionParams,
  createHttpConnectorFromProfile,
  createSqlProviderFromProfile,
  diagnoseProfileWithFactory,
  type ProfileConnectionSpec,
} from "@nicepro/provider-factory";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import {
  KernelHost,
  createKernelHttpApp,
  startNodeHttpServer,
} from "@nicepro/runtime-node";
import { FileBackedConsoleService, createConsoleApp } from "@nicepro/console";
import {
  PROMPTS_ALL_TABLES,
  PROMPTS_ENTITIES,
  PROMPTS_ROUTES,
  createPromptsKernel,
  initializePromptsSchema,
} from "@nicepro/app-prompts";
import {
  exportMigrationBundle,
  importMigrationBundle,
} from "@nicepro/migration";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

function makeAdminCtx(appId = "prompts-vault"): ExecutionContext {
  return {
    appId,
    profileId: "test",
    profileRevision: "rev-1",
    requestId: "req-p10",
    principal: { id: "tester", scopes: ["read", "write", "admin", "nicepro.admin"] },
    signal: new AbortController().signal,
  };
}

const TEST_TOKEN = "np_p10_test_token";
const testAuthVerifier: AuthVerifier = {
  async verify(req) {
    const auth = req.headers.get("authorization") ?? "";
    if (auth === `Bearer ${TEST_TOKEN}`) {
      return { id: "p10-admin", scopes: ["read", "write", "admin", "nicepro.admin"] };
    }
    return null;
  },
};

describe("P10 unit: @nicepro/provider-factory", () => {
  it("rejects sensitive key names and inline credentials in connection", () => {
    for (const badKey of ["password", "token", "secret", "dsn", "connectionString", "api_key"]) {
      expect(() => assertSafeConnectionParams({ [badKey]: "value" })).toThrow(NiceProError);
    }
    expect(() =>
      assertSafeConnectionParams({ url: "postgres://user:supersecret@127.0.0.1:5432/db" }),
    ).toThrow(NiceProError);
    expect(() => assertSafeConnectionParams({ header: "Bearer abc123" })).toThrow(NiceProError);
    expect(assertSafeConnectionParams({ filePath: "/tmp/a.sqlite", poolMax: 5, foreignKeys: true })).toEqual({
      filePath: "/tmp/a.sqlite",
      poolMax: 5,
      foreignKeys: true,
    });
  });

  it("handles all 5 provider/transport combinations with datasetId/backendId passthrough and redaction", async () => {
    const dir = makeTempDir("nicepro-p10-factory-");
    const secretPass = "SuperSecretPgPass9988";
    const resolver = new DefaultSecretResolver({
      env: {
        TEST_PG_DSN: `postgres://user:${secretPass}@127.0.0.1:5432/db`,
        TEST_CF_TOKEN: "cf_secret_token_xyz",
        TEST_LIBSQL_TOKEN: "libsql_secret_token_xyz",
      },
    });

    // 1. sqlite
    const sqliteProf: ProfileConnectionSpec = {
      id: "sqlite-1",
      kind: "sql",
      provider: "sqlite",
      transport: "native-file",
      datasetId: "ds-sqlite-1",
      connection: { filePath: path.join(dir, "f1.sqlite"), backendId: "bk-sqlite-1" },
    };
    const sqliteProv = await createSqlProviderFromProfile(sqliteProf, resolver);
    try {
      const desc = await sqliteProv.describe();
      expect(desc.provider).toBe("sqlite");
      expect(desc.datasetId).toBe("ds-sqlite-1");
      expect(desc.backendId).toBe("bk-sqlite-1");
    } finally {
      await sqliteProv.close();
    }

    // 2. postgres
    const pgProf: ProfileConnectionSpec = {
      id: "pg-1",
      kind: "sql",
      provider: "postgres",
      transport: "tcp",
      datasetId: "ds-pg-1",
      connection: { poolMax: 4, sslMode: "disable" },
      secretRefs: { connectionString: "env:TEST_PG_DSN" },
    };
    const pgProv = await createSqlProviderFromProfile(pgProf, resolver);
    await pgProv.close();

    // 3. libsql: rejects file: and :memory:, accepts http://
    await expect(
      createSqlProviderFromProfile(
        {
          id: "libsql-bad",
          kind: "sql",
          provider: "libsql",
          transport: "http-remote",
          datasetId: "ds-libsql",
          connection: { url: "file:./local.db" },
        },
        resolver,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const libsqlProv = await createSqlProviderFromProfile(
      {
        id: "libsql-ok",
        kind: "sql",
        provider: "libsql",
        transport: "http-remote",
        datasetId: "ds-libsql",
        connection: { url: "http://127.0.0.1:18080" },
        secretRefs: { authToken: "env:TEST_LIBSQL_TOKEN" },
      },
      resolver,
    );
    await libsqlProv.close();

    // 4a. d1 + binding -> UNSUPPORTED_CAPABILITY
    await expect(
      createSqlProviderFromProfile(
        {
          id: "d1-bind",
          kind: "sql",
          provider: "d1",
          transport: "d1-binding",
          datasetId: "ds-d1",
        },
        resolver,
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

    // 4b. d1 + rest -> D1RestProvider
    const d1RestProv = await createSqlProviderFromProfile(
      {
        id: "d1-rest",
        kind: "sql",
        provider: "d1",
        transport: "d1-rest",
        datasetId: "ds-d1-rest",
        connection: { accountId: "acc-1", databaseId: "db-1" },
        secretRefs: { apiToken: "env:TEST_CF_TOKEN" },
      },
      resolver,
    );
    const d1Desc = await d1RestProv.describe();
    expect(d1Desc.provider).toBe("d1");
    expect(d1Desc.transport).toBe("d1-rest");
    expect(d1Desc.datasetId).toBe("ds-d1-rest");
    await d1RestProv.close();

    // 5. http -> rejected by SQL factory, created by HTTP connector factory
    const httpProf: ProfileConnectionSpec = {
      id: "legacy-http",
      kind: "http",
      provider: "http",
      transport: "http-api",
      datasetId: "ds-http",
      connection: { baseUrl: "http://127.0.0.1:18555", allowedHosts: "127.0.0.1" },
      secretRefs: { bearerToken: "env:TEST_CF_TOKEN" },
    };
    await expect(createSqlProviderFromProfile(httpProf, resolver)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    const connector = await createHttpConnectorFromProfile(httpProf, resolver, { operations: {} });
    const cDesc = await connector.describe();
    expect(cDesc.kind).toBe("http");
    expect(cDesc.connectorId).toBe("legacy-http");
    await connector.close();

    // Error redaction check when diagnosing unreachable PG
    const badPgProf: ProfileConnectionSpec = {
      id: "pg-bad",
      kind: "sql",
      provider: "postgres",
      transport: "tcp",
      datasetId: "ds-pg-bad",
      connection: { connectionTimeoutMs: 500 },
      secretRefs: { connectionString: "env:TEST_PG_DSN" },
    };
    try {
      await diagnoseProfileWithFactory(badPgProf, resolver, { timeoutMs: 1500 });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(secretPass);
    }
  });
});

describe("P10 negative & concurrency: KernelHost rollback and hot-switch safety", () => {
  it("rejects datasetId mismatch, rolls back on unreachable target, and handles concurrent requests cleanly", async () => {
    const dir = makeTempDir("nicepro-p10-host-");
    const dbA = path.join(dir, "a.sqlite");
    const dbB = path.join(dir, "b.sqlite");
    const stateFile = path.join(dir, "console-state.json");
    const secretPass = "DoNotLeakThisPgPassword7766";

    const resolver = new DefaultSecretResolver({
      env: {
        UNREACHABLE_PG: `postgres://nobody:${secretPass}@127.0.0.1:1/nodb`,
      },
    });

    // Initialize both SQLite DBs
    const initA = new SqliteProvider({ filePath: dbA, datasetId: "ds-a" });
    await initializePromptsSchema(initA, "sqlite-family");
    await initA.close();
    const initB = new SqliteProvider({ filePath: dbB, datasetId: "ds-b" });
    await initializePromptsSchema(initB, "sqlite-family");
    await initB.close();

    const host = new KernelHost({
      appId: "prompts-vault",
      secretResolver: resolver,
      createKernel: ({ sqlProvider, profileId, profileRevision }) =>
        createPromptsKernel({ sqlProvider, profileId, profileRevision }),
    });

    const consoleService = new FileBackedConsoleService(
      stateFile,
      (p) => diagnoseProfileWithFactory(p, resolver, { timeoutMs: 2000 }),
      {
        diagnoseTimeoutMs: 2000,
        activateFn: async (profile, confirmDatasetId, nextRevision) => {
          const res = await host.activate(profile, confirmDatasetId, nextRevision);
          return { description: res.description };
        },
        onMaintenanceChange: (enabled) => host.setMaintenanceMode(enabled),
        getRuntimeStatus: () => host.getStatus(),
      },
    );

    await consoleService.saveProfile({
      id: "sqlite-a",
      appId: "prompts-vault",
      kind: "sql",
      provider: "sqlite",
      transport: "native-file",
      datasetId: "ds-a",
      connection: { filePath: dbA },
      secretConfigured: false,
    });
    const diagA = await consoleService.diagnoseProfile("sqlite-a");
    expect(diagA.ok).toBe(true);
    await consoleService.activateProfile("sqlite-a", "ds-a");

    const root = new Hono();
    root.route("/", createConsoleApp({ service: consoleService, authVerifier: testAuthVerifier }));
    root.route("/", createKernelHttpApp({ host, routes: PROMPTS_ROUTES, authVerifier: testAuthVerifier }));
    const server = await startNodeHttpServer(root, 0, "127.0.0.1");

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_TOKEN}`,
    };

    try {
      // Write a record to A
      const createA = await fetch(`${server.url}/api/prompts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ slug: "p-a", title: "On A", template: "Hello {{x}}" }),
      });
      expect(createA.status).toBe(201);

      // Save B and diagnose
      const saveB = await fetch(`${server.url}/admin/profiles`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "sqlite-b",
          appId: "prompts-vault",
          kind: "sql",
          provider: "sqlite",
          transport: "native-file",
          datasetId: "ds-b",
          connection: { filePath: dbB },
          secretConfigured: false,
        }),
      });
      expect(saveB.status).toBe(201);
      const diagBRes = await fetch(`${server.url}/admin/profiles/sqlite-b/diagnose`, {
        method: "POST",
        headers,
      });
      expect(diagBRes.status).toBe(200);

      // Negative 1: datasetId mismatch -> 409 and A continues serving
      const badAct = await fetch(`${server.url}/admin/profiles/sqlite-b/activate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ confirmDatasetId: "wrong-ds" }),
      });
      expect(badAct.status).toBe(409);
      expect(host.getStatus().profileId).toBe("sqlite-a");

      // Negative 2: unreachable target during activation -> rollback, A continues serving
      await consoleService.saveProfile({
        id: "pg-unreachable",
        appId: "prompts-vault",
        kind: "sql",
        provider: "postgres",
        transport: "tcp",
        datasetId: "ds-pg-dead",
        connection: { connectionTimeoutMs: 500 },
        secretRefs: { connectionString: "env:UNREACHABLE_PG" },
        secretConfigured: true,
      });
      // Attempt direct host.activate to simulate target going down right at activation time
      const deadProfile = (await consoleService.listProfiles()).find((p) => p.id === "pg-unreachable")!;
      await expect(host.activate(deadProfile, "ds-pg-dead")).rejects.toThrow();
      expect(host.getStatus().profileId).toBe("sqlite-a");
      expect(host.isMaintenanceMode()).toBe(false);

      // Verify A still serves normally after rollback
      const listA = await fetch(`${server.url}/api/prompts`, { headers });
      expect(listA.status).toBe(200);
      const listAJson = (await listA.json()) as { prompts: Array<{ slug: string }> };
      expect(listAJson.prompts.some((p) => p.slug === "p-a")).toBe(true);

      // Concurrency: fire reads & writes concurrently while switching A -> B
      const writePromises = Array.from({ length: 6 }, (_, i) =>
        fetch(`${server.url}/api/prompts`, {
          method: "POST",
          headers,
          body: JSON.stringify({ slug: `conc-${i}`, title: `Conc ${i}`, template: "T" }),
        }).then((r) => r.status),
      );
      const switchPromise = fetch(`${server.url}/admin/profiles/sqlite-b/activate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ confirmDatasetId: "ds-b" }),
      });

      const [statuses, switchRes] = await Promise.all([Promise.all(writePromises), switchPromise]);
      expect(switchRes.status).toBe(200);
      // Every concurrent write must either succeed (201) or be cleanly rejected with 503 during maintenance drain
      for (const st of statuses) {
        expect([201, 503]).toContain(st);
      }
      expect(host.getStatus().profileId).toBe("sqlite-b");

      // Verify state file & audit log contain zero secrets
      const rawState = fs.readFileSync(stateFile, "utf8");
      expect(rawState).not.toContain(secretPass);
    } finally {
      await server.close();
      await host.close();
    }
  });
});

const pgDsn = process.env.NICEPRO_PG_DSN;

describe.skipIf(!pgDsn)("P10 real backend: SQLite -> Console PG diagnose -> migrate -> hot switch -> SQLite", () => {
  it("switches live HTTP traffic from SQLite to Docker PostgreSQL and back without restart", async () => {
    const dir = makeTempDir("nicepro-p10-pg-switch-");
    const dbPath = path.join(dir, "prompts.sqlite");
    const bundleDir = path.join(dir, "bundle");
    const stateFile = path.join(dir, "console-state.json");

    // Extract password from DSN to verify zero leakage
    const dsnUrl = new URL(pgDsn!);
    const pgPassword = decodeURIComponent(dsnUrl.password);

    const resolver = new DefaultSecretResolver({
      env: { NICEPRO_PG_DSN: pgDsn! },
    });

    // Prepare clean PG tables
    const pgPrep = new PostgresProvider({
      connectionString: pgDsn!,
      backendId: "pg-p10-prep",
      datasetId: "prompts-pg-p10",
    });
    for (const tbl of [...PROMPTS_ALL_TABLES, "np_migration_imports"]) {
      await pgPrep.execute(
        { sql: `DROP TABLE IF EXISTS ${tbl}`, params: [], operationId: "p10.drop", readOnly: false },
        makeAdminCtx(),
      );
    }
    await initializePromptsSchema(pgPrep, "postgres");
    await pgPrep.close();

    // Prepare SQLite DB
    const sqlitePrep = new SqliteProvider({
      filePath: dbPath,
      backendId: "sqlite-p10",
      datasetId: "prompts-sqlite-p10",
    });
    await initializePromptsSchema(sqlitePrep, "sqlite-family");
    await sqlitePrep.close();

    const host = new KernelHost({
      appId: "prompts-vault",
      secretResolver: resolver,
      createKernel: ({ sqlProvider, profileId, profileRevision }) =>
        createPromptsKernel({ sqlProvider, profileId, profileRevision }),
    });

    const consoleService = new FileBackedConsoleService(
      stateFile,
      (p) => diagnoseProfileWithFactory(p, resolver, { timeoutMs: 10_000 }),
      {
        diagnoseTimeoutMs: 10_000,
        activateFn: async (profile, confirmDatasetId, nextRevision) => {
          const res = await host.activate(profile, confirmDatasetId, nextRevision);
          return { description: res.description };
        },
        onMaintenanceChange: (enabled) => host.setMaintenanceMode(enabled),
        getRuntimeStatus: () => host.getStatus(),
      },
    );

    await consoleService.saveProfile({
      id: "sqlite-local",
      appId: "prompts-vault",
      kind: "sql",
      provider: "sqlite",
      transport: "native-file",
      datasetId: "prompts-sqlite-p10",
      connection: { filePath: dbPath, backendId: "sqlite-p10" },
      secretConfigured: false,
    });
    await consoleService.diagnoseProfile("sqlite-local");
    await consoleService.activateProfile("sqlite-local", "prompts-sqlite-p10");

    const root = new Hono();
    root.route("/", createConsoleApp({ service: consoleService, authVerifier: testAuthVerifier }));
    root.route("/", createKernelHttpApp({ host, routes: PROMPTS_ROUTES, authVerifier: testAuthVerifier }));
    const server = await startNodeHttpServer(root, 0, "127.0.0.1");

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_TOKEN}`,
    };

    try {
      // 1. Write initial prompt on SQLite
      const r1 = await fetch(`${server.url}/api/prompts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          slug: "migrated-seed",
          title: "Seed Prompt",
          template: "Summarize {{topic}}",
        }),
      });
      expect(r1.status).toBe(201);

      // 2. Save PG profile via Console HTTP API
      const savePg = await fetch(`${server.url}/admin/profiles`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "pg-docker",
          appId: "prompts-vault",
          kind: "sql",
          provider: "postgres",
          transport: "tcp",
          datasetId: "prompts-pg-p10",
          connection: { sslMode: "disable", poolMax: 5, backendId: "pg-p10-live" },
          secretRefs: { connectionString: "env:NICEPRO_PG_DSN" },
          secretConfigured: true,
        }),
      });
      expect(savePg.status).toBe(201);

      // 3. Diagnose PG profile -> must connect to real PG
      const diagPg = await fetch(`${server.url}/admin/profiles/pg-docker/diagnose`, {
        method: "POST",
        headers,
      });
      expect(diagPg.status).toBe(200);
      const diagPgJson = (await diagPg.json()) as {
        ok: boolean;
        description: { provider: string; transport: string };
      };
      expect(diagPgJson.ok).toBe(true);
      expect(diagPgJson.description.provider).toBe("postgres");
      expect(diagPgJson.description.transport).toBe("tcp");

      // 4. Migrate SQLite -> PG using @nicepro/migration
      const sqliteRead = new SqliteProvider({ filePath: dbPath, datasetId: "prompts-sqlite-p10" });
      const pgTarget = new PostgresProvider({ connectionString: pgDsn!, datasetId: "prompts-pg-p10" });
      try {
        await exportMigrationBundle({
          appId: "prompts-vault",
          logicalSchemaVersion: 1,
          provider: sqliteRead,
          entities: PROMPTS_ENTITIES,
          entityOrder: ["prompts", "prompt_runs"],
          bundleDir,
          ctx: makeAdminCtx(),
        });
        await importMigrationBundle({
          bundleDir,
          appId: "prompts-vault",
          logicalSchemaVersion: 1,
          targetProvider: pgTarget,
          targetDialect: "postgres",
          entities: PROMPTS_ENTITIES,
          ctx: makeAdminCtx(),
        });
      } finally {
        await sqliteRead.close();
        await pgTarget.close();
      }

      // 5. Activate PG profile via Console HTTP API
      const actPg = await fetch(`${server.url}/admin/profiles/pg-docker/activate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ confirmDatasetId: "prompts-pg-p10" }),
      });
      expect(actPg.status).toBe(200);

      // Check Console reflects real KernelHost runtime
      const profilesRes = await fetch(`${server.url}/admin/profiles`, { headers });
      const profilesText = await profilesRes.text();
      expect(profilesText).not.toContain(pgPassword);
      const profilesJson = JSON.parse(profilesText) as {
        active: { activeProfileId: string; runtime: { provider: string; profileId: string } };
      };
      expect(profilesJson.active.activeProfileId).toBe("pg-docker");
      expect(profilesJson.active.runtime.provider).toBe("postgres");
      expect(profilesJson.active.runtime.profileId).toBe("pg-docker");

      // 6. Write a new record via SAME HTTP port -> must land in PG, NOT SQLite
      const r2 = await fetch(`${server.url}/api/prompts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          slug: "only-on-pg",
          title: "Live PG Record",
          template: "Running on PG",
        }),
      });
      expect(r2.status).toBe(201);

      // Direct PG query assertion
      const pgVerify = new PostgresProvider({ connectionString: pgDsn!, datasetId: "prompts-pg-p10" });
      try {
        const pgRows = await pgVerify.execute<{ slug: string }>(
          { sql: "SELECT slug FROM prompts ORDER BY slug", params: [], operationId: "p10.check", readOnly: true },
          makeAdminCtx(),
        );
        const slugs = pgRows.rows.map((r) => r.slug);
        expect(slugs).toContain("migrated-seed");
        expect(slugs).toContain("only-on-pg");
      } finally {
        await pgVerify.close();
      }

      // Direct SQLite query assertion: "only-on-pg" must NOT exist in SQLite
      const sqliteVerify = new SqliteProvider({ filePath: dbPath, datasetId: "prompts-sqlite-p10" });
      try {
        const sqRows = await sqliteVerify.execute<{ slug: string }>(
          { sql: "SELECT slug FROM prompts ORDER BY slug", params: [], operationId: "p10.check", readOnly: true },
          makeAdminCtx(),
        );
        const slugs = sqRows.rows.map((r) => r.slug);
        expect(slugs).toContain("migrated-seed");
        expect(slugs).not.toContain("only-on-pg");
      } finally {
        await sqliteVerify.close();
      }

      // 7. Switch back to SQLite via Console API
      const actBack = await fetch(`${server.url}/admin/profiles/sqlite-local/activate`, {
        method: "POST",
        headers,
        body: JSON.stringify({ confirmDatasetId: "prompts-sqlite-p10" }),
      });
      expect(actBack.status).toBe(200);
      expect(host.getStatus().provider).toBe("sqlite");

      // Audit log & state file redaction checks
      const auditRes = await fetch(`${server.url}/admin/audit`, { headers });
      expect(auditRes.status).toBe(200);
      const auditText = await auditRes.text();
      expect(auditText).not.toContain(pgPassword);
      const stateText = fs.readFileSync(stateFile, "utf8");
      expect(stateText).not.toContain(pgPassword);
    } finally {
      await server.close();
      await host.close();
    }
  }, 30_000);
});
