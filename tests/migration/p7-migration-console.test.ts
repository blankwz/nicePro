import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVerifier, ExecutionContext, SqlProvider } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import { LibSqlProvider } from "@nicepro/provider-libsql";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import { FilesystemFileStorage } from "@nicepro/storage-filesystem";
import {
  exportMigrationBundle,
  importMigrationBundle,
  planMigration,
  verifyMigrationBundle,
} from "@nicepro/migration";
import {
  HAMSTERNEST_ALL_TABLES,
  HAMSTERNEST_ENTITIES,
  createHamsterNestKernel,
  initializeHamsterNestSchema,
} from "@nicepro/app-hamsternest";
import { DefaultConsoleService, FileBackedConsoleService, createConsoleApp } from "@nicepro/console";
import { runCli, runCliAsync } from "@nicepro/cli";
import { startNodeHttpServer } from "@nicepro/runtime-node";
import type { SqlDialectFamily } from "@nicepro/query";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function makeCtx(): ExecutionContext {
  return {
    appId: "hamsternest",
    profileId: "mig",
    profileRevision: "rev-1",
    requestId: "req-mig",
    principal: { id: "migrator", scopes: ["read", "write", "nicepro.admin"] },
    signal: new AbortController().signal,
  };
}

interface EngineHandle {
  readonly name: "sqlite" | "postgres" | "libsql" | "d1";
  readonly dialect: SqlDialectFamily;
  readonly provider: SqlProvider;
  reset(): Promise<void>;
  close(): Promise<void>;
}

async function resetHamsterTables(provider: SqlProvider): Promise<void> {
  for (const tbl of [...HAMSTERNEST_ALL_TABLES, "np_migration_imports", "np_outbox_events", "np_event_dedup"]) {
    await provider.execute(
      { sql: `DROP TABLE IF EXISTS ${tbl}`, params: [], operationId: "mig.drop", readOnly: false },
      makeCtx(),
    );
  }
}

async function createSqliteEngine(dir: string, tag: string): Promise<EngineHandle> {
  const provider = new SqliteProvider({
    filePath: path.join(dir, `mig-${tag}.sqlite`),
    backendId: `sqlite-${tag}`,
    datasetId: `ds-${tag}`,
  });
  return {
    name: "sqlite",
    dialect: "sqlite-family",
    provider,
    reset: async () => {
      await resetHamsterTables(provider);
      await initializeHamsterNestSchema(provider, "sqlite-family");
    },
    close: () => provider.close(),
  };
}

async function createMiniflareD1Engine(dir: string, tag: string): Promise<EngineHandle> {
  const mf = new Miniflare({
    modules: true,
    script: `export default { fetch() { return new Response("ok"); } };`,
    d1Databases: { NICEPRO_DB: `mig-d1-${tag}` },
    d1Persist: path.join(dir, `mf-${tag}`),
  });
  const db = (await mf.getD1Database("NICEPRO_DB")) as unknown as D1DatabaseLike;
  const provider = new D1BindingProvider({ db, backendId: `d1-miniflare-${tag}`, datasetId: `ds-${tag}` });
  return {
    name: "d1",
    dialect: "sqlite-family",
    provider,
    reset: async () => {
      await resetHamsterTables(provider);
      await initializeHamsterNestSchema(provider, "sqlite-family");
    },
    close: async () => {
      await provider.close();
      await mf.dispose();
    },
  };
}

async function createPostgresEngine(dsn: string): Promise<EngineHandle> {
  const provider = new PostgresProvider({
    connectionString: dsn,
    backendId: "pg-docker-isolated",
    datasetId: "ds-pg",
  });
  return {
    name: "postgres",
    dialect: "postgres",
    provider,
    reset: async () => {
      await resetHamsterTables(provider);
      await initializeHamsterNestSchema(provider, "postgres");
    },
    close: () => provider.close(),
  };
}

async function createLibSqlEngine(url: string): Promise<EngineHandle> {
  const provider = new LibSqlProvider({
    url,
    backendId: "libsql-sqld-isolated",
    datasetId: "ds-sqld",
  });
  return {
    name: "libsql",
    dialect: "sqlite-family",
    provider,
    reset: async () => {
      await resetHamsterTables(provider);
      await initializeHamsterNestSchema(provider, "sqlite-family");
    },
    close: () => provider.close(),
  };
}

async function seedSourceData(engine: EngineHandle, storage: FilesystemFileStorage): Promise<{ id1: string; fileSha: string }> {
  const kernel = createHamsterNestKernel({
    sqlProvider: engine.provider,
    profileId: `src-${engine.name}`,
    profileRevision: "rev-1",
  });

  const c1 = await kernel.executeOperation(
    "item.create",
    {
      body: {
        title: "Active Item 中文",
        content: "content-1",
        tags: ["tagA", "中文"],
        starred: true,
        source_url: "https://example.com/1",
        source_person: "Bob",
        published_at: "2025-02-02 09:00:00",
        meta: { b: 2, a: 1, nested: [true, null, "x"], crypt: "secret-blob" },
      },
    },
    makeCtx(),
  );
  const id1 = String((c1.data as { item: { id: string } }).item.id);

  const c2 = await kernel.executeOperation(
    "item.create",
    { body: { title: "Deleted Item", content: "content-2", starred: false } },
    makeCtx(),
  );
  const id2 = String((c2.data as { item: { id: string } }).item.id);
  await kernel.executeOperation("item.delete", { params: { id: id2 } }, makeCtx());

  await kernel.executeOperation(
    "annotation.create",
    { body: { item_id: id1, quote: "quoted", anchor: { pos: 10 } } },
    makeCtx(),
  );

  const fileMeta = await storage.put(
    `items/${id1}/doc.bin`,
    new Uint8Array([10, 20, 30, 40, 50]),
    { contentType: "application/octet-stream" },
    makeCtx(),
  );
  return { id1, fileSha: fileMeta.sha256 };
}

describe("P7: Cross-engine migration bundles, integrity guards, CLI & Admin Console", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p7-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("migrates SQLite <-> Miniflare D1 with IDs, soft-deletes, meta, relations, attachment SHA-256, and rejects tampered/duplicate bundles", async () => {
    const src = await createSqliteEngine(tmpDir, "s1");
    const dst = await createMiniflareD1Engine(tmpDir, "d1");
    const srcStorage = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "src-files-1") });
    const dstStorage = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "dst-files-1") });

    try {
      await src.reset();
      await dst.reset();
      const { id1, fileSha } = await seedSourceData(src, srcStorage);

      const bundleDir = path.join(tmpDir, "bundle-sqlite-d1");
      const manifest = await exportMigrationBundle({
        provider: src.provider,
        appId: "hamsternest",
        logicalSchemaVersion: 1,
        entities: HAMSTERNEST_ENTITIES,
        entityOrder: ["items", "inbox", "tasks", "annotations"],
        bundleDir,
        fileStorage: srcStorage,
        ctx: makeCtx(),
      });
      expect(manifest.webhookReplayPolicy).toBe("paused");
      expect(runCli(["migrate", "verify", bundleDir]).exitCode).toBe(0);

      const imported = await importMigrationBundle({
        targetProvider: dst.provider,
        targetDialect: dst.dialect,
        appId: "hamsternest",
        logicalSchemaVersion: 1,
        entities: HAMSTERNEST_ENTITIES,
        bundleDir,
        targetFileStorage: dstStorage,
        ctx: makeCtx(),
      });
      expect(imported.importedRows).toBe(3);
      expect(imported.importedFiles).toBe(1);
      expect(imported.verifiedDigest).toBe(manifest.canonicalDigest);
      expect((await dstStorage.head(`items/${id1}/doc.bin`, makeCtx()))?.sha256).toBe(fileSha);

      // Duplicate import rejected
      await expect(
        importMigrationBundle({
          targetProvider: dst.provider,
          targetDialect: dst.dialect,
          appId: "hamsternest",
          logicalSchemaVersion: 1,
          entities: HAMSTERNEST_ENTITIES,
          bundleDir,
          ctx: makeCtx(),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // Tampered NDJSON rejected
      const itemsPath = path.join(bundleDir, "records", "items.ndjson");
      const orig = fs.readFileSync(itemsPath, "utf8");
      fs.writeFileSync(itemsPath, orig.replace("Active Item", "Tampered"), "utf8");
      expect(() => verifyMigrationBundle({ bundleDir })).toThrowError(/canonicalDigest/);

      // Wrong appId rejected
      fs.writeFileSync(itemsPath, orig, "utf8");
      expect(() => verifyMigrationBundle({ bundleDir, expectedAppId: "inventory-demo" })).toThrowError(/does not match/);
    } finally {
      await src.close();
      await dst.close();
    }
  }, 20000);

  // When Docker PG & remote sqld are available, run ALL 12 directed cross-engine pairs!
  const pgDsn = process.env.NICEPRO_PG_DSN;
  const libsqlUrl = process.env.NICEPRO_LIBSQL_URL;
  // Real-backend case: reported as skipped (NOT_RUN) when env var is unset, never silently dropped.
  {
    it.skipIf(!(pgDsn && libsqlUrl))("executes all 12 directed cross-engine migrations across SQLite, PostgreSQL, remote sqld, and Miniflare D1 with identical canonicalDigest", async () => {
      const sqlite = await createSqliteEngine(tmpDir, "matrix-sqlite");
      const pg = await createPostgresEngine(pgDsn!);
      const libsql = await createLibSqlEngine(libsqlUrl!);
      const d1 = await createMiniflareD1Engine(tmpDir, "matrix-d1");
      const engines: EngineHandle[] = [sqlite, pg, libsql, d1];

      try {
        let pairCount = 0;
        for (const src of engines) {
          for (const dst of engines) {
            if (src.name === dst.name) continue;
            pairCount++;
            const pairTag = `${src.name}-to-${dst.name}`;
            const pairSrcStorage = new FilesystemFileStorage({ rootDir: path.join(tmpDir, `fs-src-${pairTag}`) });
            const pairDstStorage = new FilesystemFileStorage({ rootDir: path.join(tmpDir, `fs-dst-${pairTag}`) });
            const bundleDir = path.join(tmpDir, `bundle-${pairTag}`);

            await src.reset();
            await dst.reset();
            const { id1, fileSha } = await seedSourceData(src, pairSrcStorage);

            const manifest = await exportMigrationBundle({
              provider: src.provider,
              appId: "hamsternest",
              logicalSchemaVersion: 1,
              entities: HAMSTERNEST_ENTITIES,
              entityOrder: ["items", "inbox", "tasks", "annotations"],
              bundleDir,
              fileStorage: pairSrcStorage,
              ctx: makeCtx(),
            });

            const imported = await importMigrationBundle({
              targetProvider: dst.provider,
              targetDialect: dst.dialect,
              appId: "hamsternest",
              logicalSchemaVersion: 1,
              entities: HAMSTERNEST_ENTITIES,
              bundleDir,
              targetFileStorage: pairDstStorage,
              ctx: makeCtx(),
            });

            expect(imported.verifiedDigest, `Digest mismatch for ${pairTag}`).toBe(manifest.canonicalDigest);
            expect(imported.importedRows).toBe(3);
            expect((await pairDstStorage.head(`items/${id1}/doc.bin`, makeCtx()))?.sha256).toBe(fileSha);
          }
        }
        expect(pairCount).toBe(12);
      } finally {
        for (const e of engines) {
          await e.reset().catch(() => {});
          await e.close();
        }
      }
    }, 120000);
  }

  it("wires real Admin Console endpoints with strict admin scope, diagnosis before activation, and dataset confirmation", async () => {
    const dbFile = path.join(tmpDir, "console-target.sqlite");
    const sqlite = new SqliteProvider({ filePath: dbFile, backendId: "sqlite-console", datasetId: "ds-1" });

    const service = new DefaultConsoleService(async () => sqlite.describe());
    const authVerifier: AuthVerifier = {
      async verify(req) {
        const auth = req.headers.get("authorization");
        if (auth === "Bearer admin-secret") return { id: "admin", scopes: ["nicepro.admin"] };
        if (auth === "Bearer user-write") return { id: "user", scopes: ["read", "write"] };
        return null;
      },
    };
    const server = await startNodeHttpServer(createConsoleApp({ service, authVerifier }), 0);

    try {
      const htmlRes = await fetch(`${server.url}/console`);
      expect(htmlRes.status).toBe(200);

      const forbidden = await fetch(`${server.url}/admin/profiles`, {
        headers: { Authorization: "Bearer user-write" },
      });
      expect(forbidden.status).toBe(401);

      const saveRes = await fetch(`${server.url}/admin/profiles`, {
        method: "POST",
        headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "sqlite-main",
          appId: "hamsternest",
          kind: "sql",
          provider: "sqlite",
          datasetId: "ds-1",
          secretConfigured: true,
        }),
      });
      expect(saveRes.status).toBe(201);

      const earlyAct = await fetch(`${server.url}/admin/profiles/sqlite-main/activate`, {
        method: "POST",
        headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ confirmDatasetId: "ds-1" }),
      });
      expect(earlyAct.status).toBe(409);

      const diagRes = await fetch(`${server.url}/admin/profiles/sqlite-main/diagnose`, {
        method: "POST",
        headers: { Authorization: "Bearer admin-secret" },
      });
      expect(diagRes.status).toBe(200);

      const wrongDs = await fetch(`${server.url}/admin/profiles/sqlite-main/activate`, {
        method: "POST",
        headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ confirmDatasetId: "wrong-dataset" }),
      });
      expect(wrongDs.status).toBe(409);

      const okAct = await fetch(`${server.url}/admin/profiles/sqlite-main/activate`, {
        method: "POST",
        headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
        body: JSON.stringify({ confirmDatasetId: "ds-1" }),
      });
      expect(okAct.status).toBe(200);

      const cliDraft = runCli([
        "config",
        "validate",
        path.join(repoRoot, "examples/hamsternest/profiles.plan.yaml"),
        "--draft",
      ]);
      expect(cliDraft.exitCode).toBe(0);
    } finally {
      await server.close();
      await sqlite.close();
    }
  });

  it("supports same-database export/restore on SQLite & Miniflare D1, plus checkpoint resume on mid-import failure with source intact", async () => {
    const srcSqlite = await createSqliteEngine(tmpDir, "same-sqlite");
    const srcD1 = await createMiniflareD1Engine(tmpDir, "same-d1");
    const dstResume = await createSqliteEngine(tmpDir, "resume-dst");

    try {
      // 1. Same-DB restore on SQLite and Miniflare D1 (2 of 4 engines)
      for (const engine of [srcSqlite, srcD1]) {
        const tag = `same-${engine.name}`;
        const fsSrc = new FilesystemFileStorage({ rootDir: path.join(tmpDir, `fs-${tag}-src`) });
        const fsDst = new FilesystemFileStorage({ rootDir: path.join(tmpDir, `fs-${tag}-dst`) });
        const bundleDir = path.join(tmpDir, `bundle-${tag}`);

        await engine.reset();
        const { id1, fileSha } = await seedSourceData(engine, fsSrc);
        const manifest = await exportMigrationBundle({
          provider: engine.provider,
          appId: "hamsternest",
          logicalSchemaVersion: 1,
          entities: HAMSTERNEST_ENTITIES,
          entityOrder: ["items", "inbox", "tasks", "annotations"],
          bundleDir,
          fileStorage: fsSrc,
          ctx: makeCtx(),
        });

        // Preflight plan detects same-database restore and rejects wrong datasetId
        const desc = await engine.provider.describe();
        await expect(
          planMigration({
            bundleDir,
            targetProvider: engine.provider,
            expectedAppId: "hamsternest",
            confirmTargetDatasetId: "wrong-ds",
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        const plan = await planMigration({
          bundleDir,
          targetProvider: engine.provider,
          expectedAppId: "hamsternest",
          confirmTargetDatasetId: desc.datasetId,
        });
        expect(plan.sameDatasetRestore).toBe(true);
        expect(plan.totalRows).toBe(3);

        // Simulate wipe & restore into the same database engine
        await engine.reset();
        const restored = await importMigrationBundle({
          targetProvider: engine.provider,
          targetDialect: engine.dialect,
          appId: "hamsternest",
          logicalSchemaVersion: 1,
          entities: HAMSTERNEST_ENTITIES,
          bundleDir,
          targetFileStorage: fsDst,
          ctx: makeCtx(),
        });
        expect(restored.verifiedDigest).toBe(manifest.canonicalDigest);
        expect((await fsDst.head(`items/${id1}/doc.bin`, makeCtx()))?.sha256).toBe(fileSha);
      }

      // 2. Mid-import failure + source intact + checkpoint resume
      const fsSrc = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "fs-resume-src") });
      const fsDst = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "fs-resume-dst") });
      const bundleDir = path.join(tmpDir, "bundle-resume");
      const checkpointFile = path.join(tmpDir, "resume.checkpoint.json");

      await srcSqlite.reset();
      await dstResume.reset();
      const { id1, fileSha } = await seedSourceData(srcSqlite, fsSrc);
      const manifest = await exportMigrationBundle({
        provider: srcSqlite.provider,
        appId: "hamsternest",
        logicalSchemaVersion: 1,
        entities: HAMSTERNEST_ENTITIES,
        entityOrder: ["items", "inbox", "tasks", "annotations"],
        bundleDir,
        fileStorage: fsSrc,
        ctx: makeCtx(),
      });

      // Simulate crash right after importing the 1st row
      await expect(
        importMigrationBundle({
          targetProvider: dstResume.provider,
          targetDialect: dstResume.dialect,
          appId: "hamsternest",
          logicalSchemaVersion: 1,
          entities: HAMSTERNEST_ENTITIES,
          bundleDir,
          targetFileStorage: fsDst,
          checkpointFile,
          ctx: makeCtx(),
          onRowImported: ({ rowIndex }) => {
            if (rowIndex === 0) {
              throw new Error("Simulated mid-import crash");
            }
          },
        }),
      ).rejects.toThrow("Simulated mid-import crash");

      // Checkpoint file recorded progress; source DB remains untouched
      const cp = JSON.parse(fs.readFileSync(checkpointFile, "utf8")) as {
        status: string;
        currentEntityRowCount: number;
      };
      expect(cp.status).toBe("in_progress");
      expect(cp.currentEntityRowCount).toBe(1);

      const srcVerifyDir = path.join(tmpDir, "src-still-intact");
      const srcReExport = await exportMigrationBundle({
        provider: srcSqlite.provider,
        appId: "hamsternest",
        logicalSchemaVersion: 1,
        entities: HAMSTERNEST_ENTITIES,
        entityOrder: ["items", "inbox", "tasks", "annotations"],
        bundleDir: srcVerifyDir,
        fileStorage: fsSrc,
        ctx: makeCtx(),
      });
      expect(srcReExport.canonicalDigest).toBe(manifest.canonicalDigest);

      // Resume from checkpoint completes cleanly with exact canonicalDigest
      const resumed = await importMigrationBundle({
        targetProvider: dstResume.provider,
        targetDialect: dstResume.dialect,
        appId: "hamsternest",
        logicalSchemaVersion: 1,
        entities: HAMSTERNEST_ENTITIES,
        bundleDir,
        targetFileStorage: fsDst,
        checkpointFile,
        resume: true,
        ctx: makeCtx(),
      });
      expect(resumed.resumedFromCheckpoint).toBe(true);
      expect(resumed.importedRows).toBe(2); // 1 row was already imported before crash
      expect(resumed.verifiedDigest).toBe(manifest.canonicalDigest);
      expect((await fsDst.head(`items/${id1}/doc.bin`, makeCtx()))?.sha256).toBe(fileSha);

      const cpDone = JSON.parse(fs.readFileSync(checkpointFile, "utf8")) as { status: string };
      expect(cpDone.status).toBe("completed");
    } finally {
      await srcSqlite.close();
      await srcD1.close();
      await dstResume.close();
    }
  }, 20000);

  // Real-backend case: reported as skipped (NOT_RUN) when env var is unset, never silently dropped.
  {
    it.skipIf(!(pgDsn && libsqlUrl))(
      "supports same-database export/restore on REAL Docker PostgreSQL and REAL Docker remote sqld (completes 4/4 same-DB restore)",
      async () => {
        const pg = await createPostgresEngine(pgDsn!);
        const libsql = await createLibSqlEngine(libsqlUrl!);
        try {
          for (const engine of [pg, libsql]) {
            const tag = `same-${engine.name}`;
            const fsSrc = new FilesystemFileStorage({ rootDir: path.join(tmpDir, `fs-${tag}-src`) });
            const fsDst = new FilesystemFileStorage({ rootDir: path.join(tmpDir, `fs-${tag}-dst`) });
            const bundleDir = path.join(tmpDir, `bundle-${tag}`);

            await engine.reset();
            const { id1, fileSha } = await seedSourceData(engine, fsSrc);
            const manifest = await exportMigrationBundle({
              provider: engine.provider,
              appId: "hamsternest",
              logicalSchemaVersion: 1,
              entities: HAMSTERNEST_ENTITIES,
              entityOrder: ["items", "inbox", "tasks", "annotations"],
              bundleDir,
              fileStorage: fsSrc,
              ctx: makeCtx(),
            });

            await engine.reset();
            const restored = await importMigrationBundle({
              targetProvider: engine.provider,
              targetDialect: engine.dialect,
              appId: "hamsternest",
              logicalSchemaVersion: 1,
              entities: HAMSTERNEST_ENTITIES,
              bundleDir,
              targetFileStorage: fsDst,
              ctx: makeCtx(),
            });
            expect(restored.verifiedDigest).toBe(manifest.canonicalDigest);
            expect((await fsDst.head(`items/${id1}/doc.bin`, makeCtx()))?.sha256).toBe(fileSha);
          }
        } finally {
          await pg.reset().catch(() => {});
          await libsql.reset().catch(() => {});
          await pg.close();
          await libsql.close();
        }
      },
      30000,
    );
  }

  it("persists Console state across restart, renders interactive UI, and executes full CLI subcommands (doctor, profile, migrate plan/export/import)", async () => {
    const stateFile = path.join(tmpDir, "console-state.json");
    const srcEngine = await createSqliteEngine(tmpDir, "cli-src");
    const dstEngine = await createSqliteEngine(tmpDir, "cli-dst");
    const bundleDir = path.join(tmpDir, "cli-bundle");
    const fsSrc = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "cli-fs-src") });
    const fsDst = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "cli-fs-dst") });

    const authVerifier: AuthVerifier = {
      async verify(req) {
        if (req.headers.get("authorization") === "Bearer admin-secret") {
          return { id: "admin", scopes: ["nicepro.admin"] };
        }
        return null;
      },
    };

    try {
      await srcEngine.reset();
      await dstEngine.reset();
      await seedSourceData(srcEngine, fsSrc);

      // 1. CLI migrate export -> migrate verify -> migrate plan -> migrate import
      const expRes = await runCliAsync(
        ["migrate", "export", "--bundle", bundleDir, "--app", "hamsternest", "--schema", "1"],
        {
          sourceProvider: srcEngine.provider,
          entities: HAMSTERNEST_ENTITIES,
          entityOrder: ["items", "inbox", "tasks", "annotations"],
          fileStorage: fsSrc,
          ctx: makeCtx(),
        },
      );
      expect(expRes.exitCode).toBe(0);

      const verRes = runCli(["migrate", "verify", bundleDir, "--app", "hamsternest", "--schema", "1"]);
      expect(verRes.exitCode).toBe(0);

      const dstDesc = await dstEngine.provider.describe();
      const planRes = await runCliAsync(
        ["migrate", "plan", "--bundle", bundleDir, "--confirm-dataset", dstDesc.datasetId, "--app", "hamsternest"],
        { targetProvider: dstEngine.provider },
      );
      expect(planRes.exitCode).toBe(0);

      const impRes = await runCliAsync(
        ["migrate", "import", "--bundle", bundleDir, "--app", "hamsternest", "--schema", "1"],
        {
          targetProvider: dstEngine.provider,
          targetDialect: dstEngine.dialect,
          entities: HAMSTERNEST_ENTITIES,
          targetFileStorage: fsDst,
          ctx: makeCtx(),
        },
      );
      expect(impRes.exitCode).toBe(0);

      // 2. FileBackedConsoleService: save SQL + HTTP profiles, diagnose, toggle maintenance, verify bundle
      const service1 = new FileBackedConsoleService(stateFile, async () => dstEngine.provider.describe());
      const server1 = await startNodeHttpServer(createConsoleApp({ service: service1, authVerifier }), 0);
      try {
        const html = await (await fetch(`${server1.url}/console`)).text();
        expect(html).toContain('id="profile-form"');
        expect(html).toContain('id="verify-form"');
        expect(html).toContain('id="activate-form"');
        expect(html).toContain("/admin/profiles");
        expect(html).toContain("/admin/maintenance");
        expect(html).toContain("/admin/migrations/verify");

        const saveSql = await fetch(`${server1.url}/admin/profiles`, {
          method: "POST",
          headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "sqlite-persisted",
            appId: "hamsternest",
            kind: "sql",
            provider: "sqlite",
            datasetId: dstDesc.datasetId,
            secretRef: "env:NICEPRO_SQLITE_PATH",
            secretConfigured: true,
            password: "raw-secret-must-not-persist",
          }),
        });
        expect(saveSql.status).toBe(201);

        const saveHttp = await fetch(`${server1.url}/admin/profiles`, {
          method: "POST",
          headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "legacy-http",
            appId: "hamsternest",
            kind: "http",
            provider: "http",
            transport: "http-api",
            datasetId: "legacy-api-1",
            secretRef: "env:LEGACY_TOKEN",
            secretConfigured: true,
          }),
        });
        expect(saveHttp.status).toBe(201);

        expect(
          (
            await fetch(`${server1.url}/admin/profiles/sqlite-persisted/diagnose`, {
              method: "POST",
              headers: { Authorization: "Bearer admin-secret" },
            })
          ).status,
        ).toBe(200);

        const maintRes = await fetch(`${server1.url}/admin/maintenance`, {
          method: "POST",
          headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        });
        expect(maintRes.status).toBe(200);

        const migVerifyRes = await fetch(`${server1.url}/admin/migrations/verify`, {
          method: "POST",
          headers: { Authorization: "Bearer admin-secret", "Content-Type": "application/json" },
          body: JSON.stringify({ bundleDir, expectedAppId: "hamsternest" }),
        });
        expect(migVerifyRes.status).toBe(200);

        const migStatusRes = await fetch(`${server1.url}/admin/migrations/status`, {
          headers: { Authorization: "Bearer admin-secret" },
        });
        expect(((await migStatusRes.json()) as { lastVerification: { ok: boolean } }).lastVerification.ok).toBe(true);
      } finally {
        await server1.close();
      }

      // Raw password must never appear in persisted state file
      const rawStateText = fs.readFileSync(stateFile, "utf8");
      expect(rawStateText).not.toContain("raw-secret-must-not-persist");

      // 3. CLI profile list, profile activate (enforces verification & datasetId), and doctor
      const listRes = runCli(["profile", "list", "--state", stateFile]);
      expect(listRes.exitCode).toBe(0);
      expect((listRes.output.profiles as unknown[]).length).toBe(2);

      // Unverified HTTP profile cannot be activated
      const unverifiedAct = runCli([
        "profile",
        "activate",
        "legacy-http",
        "--confirm-dataset",
        "legacy-api-1",
        "--state",
        stateFile,
      ]);
      expect(unverifiedAct.exitCode).toBe(1);

      // Verified SQL profile activates via CLI and persists
      const cliAct = runCli([
        "profile",
        "activate",
        "sqlite-persisted",
        "--confirm-dataset",
        dstDesc.datasetId,
        "--state",
        stateFile,
      ]);
      expect(cliAct.exitCode).toBe(0);
      expect(cliAct.output.activeProfileId).toBe("sqlite-persisted");

      const doctorRes = await runCliAsync(["doctor", "--state", stateFile], {
        targetProvider: dstEngine.provider,
      });
      expect(doctorRes.exitCode).toBe(0);
      expect(doctorRes.output.ok).toBe(true);

      // 4. Simulate full Console restart: new FileBackedConsoleService reloads persisted active state
      const service2 = new FileBackedConsoleService(stateFile, async () => dstEngine.provider.describe());
      const activeAfterRestart = await service2.getActiveState();
      expect(activeAfterRestart.activeProfileId).toBe("sqlite-persisted");
      expect(activeAfterRestart.maintenanceMode).toBe(true);
      expect((await service2.listProfiles()).length).toBe(2);
      expect((await service2.getLastMigrationVerification())?.ok).toBe(true);
    } finally {
      await srcEngine.close();
      await dstEngine.close();
    }
  });
});
