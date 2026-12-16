import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { ExecutionContext } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { PostgresProvider } from "@nicepro/provider-postgres";
import { LibSqlProvider } from "@nicepro/provider-libsql";
import {
  PROMPTS_ALL_TABLES,
  createPromptsKernel,
  initializePromptsSchema,
} from "@nicepro/app-prompts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const cliEntry = path.join(repoRoot, "apps", "cli", "dist", "index.js");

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
      // ignore Windows cleanup handles
    }
  }
});

interface SubprocessCliOutput {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly json: Record<string, unknown>;
}

function execCli(args: readonly string[], extraEnv: Record<string, string> = {}): SubprocessCliOutput {
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    timeout: 30_000,
  });
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    json = { rawStdout: stdout };
  }
  return {
    status: res.status ?? 1,
    stdout,
    stderr,
    json,
  };
}

function makeCtx(): ExecutionContext {
  return {
    appId: "prompts-vault",
    profileId: "seed",
    profileRevision: "rev-1",
    requestId: "req-p11-seed",
    principal: { id: "seeder", scopes: ["read", "write", "admin"] },
    signal: new AbortController().signal,
  };
}

async function seedPromptsSqlite(filePath: string, datasetId: string): Promise<void> {
  const provider = new SqliteProvider({ filePath, datasetId });
  try {
    await initializePromptsSchema(provider, "sqlite-family");
    const kernel = createPromptsKernel({
      sqlProvider: provider,
      profileId: "seed",
      profileRevision: "rev-1",
    });
    const ctx = makeCtx();
    const p1 = await kernel.executeOperation(
      "prompt.create",
      {
        body: {
          slug: "cli-prompt-1",
          title: "CLI Prompt One",
          template: "Explain {{concept}} clearly",
          variables: ["concept"],
          tags: ["cli", "ops"],
        },
      },
      ctx,
    );
    const id1 = ((p1.data as { prompt: { id: string } }).prompt).id;
    await kernel.executeOperation(
      "prompt.render",
      {
        params: { id: id1 },
        body: { variables: { concept: "migrations" }, note: "p11-run" },
      },
      ctx,
    );
    await kernel.executeOperation(
      "prompt.create",
      {
        body: {
          slug: "cli-prompt-2",
          title: "CLI Prompt Two",
          template: "Review {{pr}}",
          variables: ["pr"],
          tags: ["review"],
        },
      },
      ctx,
    );
  } finally {
    await provider.close();
  }
}

describe("P11 E2E subprocess CLI: args, security, backup retention, SQLite pipeline & checkpoint resume", () => {
  it("returns exit code 2 on argument errors and rejects plaintext secret arguments", () => {
    const help = execCli(["--help"]);
    expect(help.status).toBe(0);
    expect(help.json.command).toBe("help");

    const badCmd = execCli(["unknown-cmd"]);
    expect(badCmd.status).toBe(2);

    const missingState = execCli(["profile", "list"]);
    expect(missingState.status).toBe(2);

    const dir = makeTempDir("nicepro-p11-sec-");
    const stateFile = path.join(dir, "state.json");

    // Reject plaintext --password flag
    const plainFlag = execCli([
      "profile",
      "save",
      "bad-pg",
      "--state",
      stateFile,
      "--app",
      "prompts-vault",
      "--provider",
      "postgres",
      "--dataset",
      "ds-1",
      "--password",
      "Secret123",
    ]);
    expect(plainFlag.status).toBe(2);

    // Reject sensitive key inside --connection
    const sensitiveConn = execCli([
      "profile",
      "save",
      "bad-pg2",
      "--state",
      stateFile,
      "--app",
      "prompts-vault",
      "--provider",
      "postgres",
      "--dataset",
      "ds-1",
      "--connection",
      "password=Secret123",
    ]);
    expect(sensitiveConn.status).toBe(2);
  });

  it("runs full subprocess export -> verify -> plan -> import -> doctor -> backup --keep 2 -> checkpoint resume", async () => {
    const dir = makeTempDir("nicepro-p11-local-");
    const stateFile = path.join(dir, "console-state.json");
    const srcDb = path.join(dir, "src.sqlite");
    const dstDb = path.join(dir, "dst.sqlite");
    const resumeDb = path.join(dir, "resume.sqlite");
    const bundleDir = path.join(dir, "bundle");
    const verifyBundleDir = path.join(dir, "verify-bundle");
    const backupsDir = path.join(dir, "backups");
    const ckptFile = path.join(dir, "import.ckpt.json");

    await seedPromptsSqlite(srcDb, "ds-src-sqlite");

    // 1. Save profiles via CLI subprocess
    const saveSrc = execCli([
      "profile",
      "save",
      "src-sqlite",
      "--state",
      stateFile,
      "--app",
      "prompts-vault",
      "--provider",
      "sqlite",
      "--transport",
      "native-file",
      "--dataset",
      "ds-src-sqlite",
      "--connection",
      `filePath=${srcDb}`,
    ]);
    expect(saveSrc.status).toBe(0);

    const saveDst = execCli([
      "profile",
      "save",
      "dst-sqlite",
      "--state",
      stateFile,
      "--app",
      "prompts-vault",
      "--provider",
      "sqlite",
      "--transport",
      "native-file",
      "--dataset",
      "ds-dst-sqlite",
      "--connection",
      `filePath=${dstDb}`,
    ]);
    expect(saveDst.status).toBe(0);

    // 2. Diagnose & activate (must warn CLI does not hot-switch running services)
    const diagSrc = execCli(["profile", "diagnose", "src-sqlite", "--state", stateFile]);
    expect(diagSrc.status).toBe(0);
    const actSrc = execCli([
      "profile",
      "activate",
      "src-sqlite",
      "--state",
      stateFile,
      "--confirm-dataset",
      "ds-src-sqlite",
    ]);
    expect(actSrc.status).toBe(0);
    expect(String(actSrc.json.notice)).toContain("Console");

    // 3. Doctor connects to live backend
    const doc = execCli(["doctor", "--state", stateFile, "--profile", "src-sqlite"]);
    expect(doc.status).toBe(0);
    expect(doc.json.ok).toBe(true);

    // App mismatch check -> exit 2
    const badApp = execCli([
      "migrate",
      "export",
      "--state",
      stateFile,
      "--profile",
      "src-sqlite",
      "--bundle",
      bundleDir,
      "--app",
      "inventory-demo",
    ]);
    expect(badApp.status).toBe(2);

    // 4. Export -> Verify -> Plan -> Import (--init-schema) -> Re-export & compare canonicalDigest
    const exp = execCli([
      "migrate",
      "export",
      "--state",
      stateFile,
      "--profile",
      "src-sqlite",
      "--bundle",
      bundleDir,
    ]);
    expect(exp.status).toBe(0);
    const srcDigest = (exp.json.manifest as { canonicalDigest: string }).canonicalDigest;

    const ver = execCli(["migrate", "verify", bundleDir, "--app", "prompts-vault"]);
    expect(ver.status).toBe(0);

    const plan = execCli([
      "migrate",
      "plan",
      "--state",
      stateFile,
      "--profile",
      "dst-sqlite",
      "--bundle",
      bundleDir,
      "--confirm-dataset",
      "ds-dst-sqlite",
    ]);
    expect(plan.status).toBe(0);

    const imp = execCli([
      "migrate",
      "import",
      "--state",
      stateFile,
      "--profile",
      "dst-sqlite",
      "--bundle",
      bundleDir,
      "--init-schema",
    ]);
    expect(imp.status).toBe(0);

    const reExp = execCli([
      "migrate",
      "export",
      "--state",
      stateFile,
      "--profile",
      "dst-sqlite",
      "--bundle",
      verifyBundleDir,
    ]);
    expect(reExp.status).toBe(0);
    expect((reExp.json.manifest as { canonicalDigest: string }).canonicalDigest).toBe(srcDigest);

    // 5. `nicepro db init` + partial-entity checkpoint resume after simulated mid-import interruption
    execCli([
      "profile",
      "save",
      "resume-sqlite",
      "--state",
      stateFile,
      "--app",
      "prompts-vault",
      "--provider",
      "sqlite",
      "--transport",
      "native-file",
      "--dataset",
      "ds-resume-sqlite",
      "--connection",
      `filePath=${resumeDb}`,
    ]);
    // Initialize schema via standalone CLI `db init`
    const dbInit = execCli(["db", "init", "--state", stateFile, "--profile", "resume-sqlite"]);
    expect(dbInit.status).toBe(0);
    expect(dbInit.json.ok).toBe(true);
    expect(dbInit.json.dialect).toBe("sqlite-family");

    // Pre-insert the exported `prompts` entity rows to simulate a crash right after completing `prompts`
    // and before importing `prompt_runs`, then resume via `--checkpoint ... --resume`.
    const promptLines = fs
      .readFileSync(path.join(bundleDir, "records", "prompts.ndjson"), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    expect(promptLines.length).toBeGreaterThanOrEqual(2);
    const partialProv = new SqliteProvider({ filePath: resumeDb, datasetId: "ds-resume-sqlite" });
    try {
      for (const line of promptLines) {
        const rec = JSON.parse(line) as Record<string, unknown>;
        const cols = Object.keys(rec);
        const placeholders = cols.map(() => "?").join(", ");
        await partialProv.execute(
          {
            sql: `INSERT INTO prompts (${cols.join(", ")}) VALUES (${placeholders})`,
            params: cols.map((c) => {
              const v = rec[c];
              if (v === undefined || v === null) return { name: c, type: "string", value: null };
              if (typeof v === "boolean") return { name: c, type: "boolean", value: v };
              if (typeof v === "number") return { name: c, type: "int32", value: v };
              if (typeof v === "object") return { name: c, type: "json", value: v };
              return { name: c, type: "string", value: String(v) };
            }),
            operationId: "p11.partial_seed",
            readOnly: false,
          },
          makeCtx(),
        );
      }
    } finally {
      await partialProv.close();
    }

    const exportId = (exp.json.manifest as { exportId: string }).exportId;
    fs.writeFileSync(
      ckptFile,
      JSON.stringify({
        checkpointVersion: 1,
        exportId,
        appId: "prompts-vault",
        targetDatasetId: "ds-resume-sqlite",
        status: "in_progress",
        completedEntities: ["prompts"],
        importedFiles: [],
        currentEntityRowCount: 0,
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const resumed = execCli([
      "migrate",
      "import",
      "--state",
      stateFile,
      "--profile",
      "resume-sqlite",
      "--bundle",
      bundleDir,
      "--checkpoint",
      ckptFile,
      "--resume",
    ]);
    expect(resumed.status).toBe(0);
    expect(resumed.json.resumedFromCheckpoint).toBe(true);
    // Only remaining `prompt_runs` (1 row) should have been imported without duplicating `prompts` (2 rows)
    expect(resumed.json.importedRows).toBe(1);
    expect(resumed.json.verifiedDigest).toBe(srcDigest);

    const resumedExp = execCli([
      "migrate",
      "export",
      "--state",
      stateFile,
      "--profile",
      "resume-sqlite",
      "--bundle",
      path.join(dir, "resume-verify"),
    ]);
    expect(resumedExp.status).toBe(0);
    expect((resumedExp.json.manifest as { canonicalDigest: string }).canonicalDigest).toBe(srcDigest);

    // 6. Backup --keep 2 executed 3 times -> only 2 folders remain and both pass migrate verify
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 25)); // ensure distinct ISO timestamps
      const b = execCli([
        "backup",
        "--state",
        stateFile,
        "--profile",
        "src-sqlite",
        "--out",
        backupsDir,
        "--keep",
        "2",
      ]);
      expect(b.status).toBe(0);
    }
    const remaining = fs
      .readdirSync(backupsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(remaining).toHaveLength(2);
    for (const folder of remaining) {
      const v = execCli(["migrate", "verify", path.join(backupsDir, folder), "--app", "prompts-vault"]);
      expect(v.status).toBe(0);
    }
  });
});

const pgDsn = process.env.NICEPRO_PG_DSN;
const libsqlUrl = process.env.NICEPRO_LIBSQL_URL;

describe.skipIf(!pgDsn)("P11 real backend subprocess CLI: SQLite -> PG -> SQLite", () => {
  it("migrates SQLite -> PG and PG -> SQLite via CLI subprocess with identical canonicalDigest and zero secret leakage", async () => {
    const dir = makeTempDir("nicepro-p11-pg-");
    const stateFile = path.join(dir, "state.json");
    const srcDb = path.join(dir, "src.sqlite");
    const backDb = path.join(dir, "back.sqlite");
    const b1 = path.join(dir, "b-sqlite-to-pg");
    const b2 = path.join(dir, "b-pg-to-sqlite");
    const b3 = path.join(dir, "b-back-verify");

    const pgPassword = decodeURIComponent(new URL(pgDsn!).password);

    // Clean PG tables
    const pgClean = new PostgresProvider({ connectionString: pgDsn!, datasetId: "ds-pg-p11" });
    for (const tbl of [...PROMPTS_ALL_TABLES, "np_migration_imports"]) {
      await pgClean.execute(
        { sql: `DROP TABLE IF EXISTS ${tbl}`, params: [], operationId: "p11.drop", readOnly: false },
        makeCtx(),
      );
    }
    await pgClean.close();

    await seedPromptsSqlite(srcDb, "ds-sq-p11");

    const allOutputs: string[] = [];
    const run = (args: readonly string[]) => {
      const r = execCli(args, { NICEPRO_PG_DSN: pgDsn! });
      allOutputs.push(r.stdout, r.stderr);
      return r;
    };

    expect(
      run([
        "profile", "save", "sq-src", "--state", stateFile, "--app", "prompts-vault",
        "--provider", "sqlite", "--dataset", "ds-sq-p11", "--connection", `filePath=${srcDb}`,
      ]).status,
    ).toBe(0);
    expect(
      run([
        "profile", "save", "pg-dst", "--state", stateFile, "--app", "prompts-vault",
        "--provider", "postgres", "--transport", "tcp", "--dataset", "ds-pg-p11",
        "--connection", "sslMode=disable", "--secret-ref", "connectionString=env:NICEPRO_PG_DSN",
      ]).status,
    ).toBe(0);
    expect(
      run([
        "profile", "save", "sq-back", "--state", stateFile, "--app", "prompts-vault",
        "--provider", "sqlite", "--dataset", "ds-back-p11", "--connection", `filePath=${backDb}`,
      ]).status,
    ).toBe(0);

    // SQLite -> PG
    const exp1 = run(["migrate", "export", "--state", stateFile, "--profile", "sq-src", "--bundle", b1]);
    expect(exp1.status).toBe(0);
    const digest1 = (exp1.json.manifest as { canonicalDigest: string }).canonicalDigest;
    expect(run(["migrate", "verify", b1]).status).toBe(0);
    expect(run(["migrate", "plan", "--state", stateFile, "--profile", "pg-dst", "--bundle", b1, "--confirm-dataset", "ds-pg-p11"]).status).toBe(0);
    expect(run(["migrate", "import", "--state", stateFile, "--profile", "pg-dst", "--bundle", b1, "--init-schema"]).status).toBe(0);
    expect(run(["doctor", "--state", stateFile, "--profile", "pg-dst"]).status).toBe(0);

    // PG -> SQLite
    const exp2 = run(["migrate", "export", "--state", stateFile, "--profile", "pg-dst", "--bundle", b2]);
    expect(exp2.status).toBe(0);
    expect((exp2.json.manifest as { canonicalDigest: string }).canonicalDigest).toBe(digest1);
    expect(run(["migrate", "verify", b2]).status).toBe(0);
    expect(run(["migrate", "plan", "--state", stateFile, "--profile", "sq-back", "--bundle", b2, "--confirm-dataset", "ds-back-p11"]).status).toBe(0);
    expect(run(["migrate", "import", "--state", stateFile, "--profile", "sq-back", "--bundle", b2, "--init-schema"]).status).toBe(0);

    const exp3 = run(["migrate", "export", "--state", stateFile, "--profile", "sq-back", "--bundle", b3]);
    expect(exp3.status).toBe(0);
    expect((exp3.json.manifest as { canonicalDigest: string }).canonicalDigest).toBe(digest1);

    // Zero secret leakage across ALL stdout/stderr & state file
    const combined = allOutputs.join("\n") + fs.readFileSync(stateFile, "utf8");
    expect(combined).not.toContain(pgPassword);
  }, 60_000);
});

describe.skipIf(!libsqlUrl)("P11 real backend subprocess CLI: SQLite -> remote sqld", () => {
  it("migrates SQLite -> remote sqld via CLI subprocess with identical canonicalDigest", async () => {
    const dir = makeTempDir("nicepro-p11-sqld-");
    const stateFile = path.join(dir, "state.json");
    const srcDb = path.join(dir, "src.sqlite");
    const b1 = path.join(dir, "b-sq-to-sqld");
    const b2 = path.join(dir, "b-sqld-verify");

    const sqldClean = new LibSqlProvider({ url: libsqlUrl!, datasetId: "ds-sqld-p11" });
    for (const tbl of [...PROMPTS_ALL_TABLES, "np_migration_imports"]) {
      await sqldClean.execute(
        { sql: `DROP TABLE IF EXISTS ${tbl}`, params: [], operationId: "p11.drop", readOnly: false },
        makeCtx(),
      );
    }
    await sqldClean.close();

    await seedPromptsSqlite(srcDb, "ds-sq-p11");

    expect(
      execCli([
        "profile", "save", "sq-src", "--state", stateFile, "--app", "prompts-vault",
        "--provider", "sqlite", "--dataset", "ds-sq-p11", "--connection", `filePath=${srcDb}`,
      ]).status,
    ).toBe(0);
    expect(
      execCli([
        "profile", "save", "sqld-dst", "--state", stateFile, "--app", "prompts-vault",
        "--provider", "libsql", "--transport", "http-remote", "--dataset", "ds-sqld-p11",
        "--connection", `url=${libsqlUrl!}`,
      ]).status,
    ).toBe(0);

    const exp1 = execCli(["migrate", "export", "--state", stateFile, "--profile", "sq-src", "--bundle", b1]);
    expect(exp1.status).toBe(0);
    const digest1 = (exp1.json.manifest as { canonicalDigest: string }).canonicalDigest;
    expect(execCli(["migrate", "verify", b1]).status).toBe(0);
    expect(execCli(["migrate", "plan", "--state", stateFile, "--profile", "sqld-dst", "--bundle", b1, "--confirm-dataset", "ds-sqld-p11"]).status).toBe(0);
    expect(execCli(["migrate", "import", "--state", stateFile, "--profile", "sqld-dst", "--bundle", b1, "--init-schema"]).status).toBe(0);
    expect(execCli(["doctor", "--state", stateFile, "--profile", "sqld-dst"]).status).toBe(0);

    const exp2 = execCli(["migrate", "export", "--state", stateFile, "--profile", "sqld-dst", "--bundle", b2]);
    expect(exp2.status).toBe(0);
    expect((exp2.json.manifest as { canonicalDigest: string }).canonicalDigest).toBe(digest1);
  }, 60_000);
});
