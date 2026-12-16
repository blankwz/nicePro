import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DefaultSecretResolver } from "@nicepro/config";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { initializePromptsSchema } from "@nicepro/app-prompts";
import { startNiceProServer, type DeployConfig } from "@nicepro/cli";
import { createClient } from "@nicepro/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const cliEntry = path.join(repoRoot, "apps", "cli", "dist", "index.js");

const drillRoot = path.join(repoRoot, "tmp", `p14-prompts-drill-${Date.now()}`);

afterAll(() => {
  try {
    fs.rmSync(drillRoot, { recursive: true, force: true });
  } catch {
    // ignore Windows temp lock cleanup
  }
});

describe("P14 Part 1: Prompts Vault local isolated dogfooding drill", () => {
  it("runs serve -> write sample data -> auto backup -> restore to fresh dir -> canonicalDigest match", async () => {
    fs.mkdirSync(drillRoot, { recursive: true });
    const stateFile = path.join(drillRoot, "console-state.json");
    const dbPath = path.join(drillRoot, "prompts-main.sqlite");
    const restoreDbPath = path.join(drillRoot, "restore", "prompts-restored.sqlite");
    const backupsDir = path.join(drillRoot, "backups");
    const filesDir = path.join(drillRoot, "files");
    const verifyExportDir = path.join(drillRoot, "restore-verify-export");
    const adminToken = "p14_drill_admin_token_isolated";

    const prep = new SqliteProvider({ filePath: dbPath, datasetId: "prompts-drill-main" });
    await initializePromptsSchema(prep, "sqlite-family");
    await prep.close();

    const resolver = new DefaultSecretResolver({
      env: { NICEPRO_ADMIN_TOKEN: adminToken },
    });

    const cfg: DeployConfig = {
      kind: "DeploymentConfig",
      app: "prompts-vault",
      mode: "production",
      stateFile,
      listen: { host: "127.0.0.1", port: 0 },
      files: { kind: "filesystem", rootDir: filesDir },
      adminTokenRef: "env:NICEPRO_ADMIN_TOKEN",
      backup: { intervalMs: 150, outDir: backupsDir, keep: 3 },
    };

    const server = await startNiceProServer({
      config: cfg,
      secretResolver: resolver,
      logWriter: () => undefined,
    });

    const client = createClient({ baseUrl: server.url, token: adminToken });

    try {
      // 1. Save, diagnose, activate SQLite profile via Console API
      await client.post("/admin/profiles", {
        body: {
          id: "sqlite-main",
          appId: "prompts-vault",
          kind: "sql",
          provider: "sqlite",
          transport: "native-file",
          datasetId: "prompts-drill-main",
          connection: { filePath: dbPath },
          secretConfigured: false,
        },
      });
      await client.post("/admin/profiles/sqlite-main/diagnose");
      await client.post("/admin/profiles/sqlite-main/activate", {
        body: { confirmDatasetId: "prompts-drill-main" },
      });

      const ready = await client.get<{ ready: boolean }>("/ready");
      expect(ready.status).toBe(200);
      expect(ready.data.ready).toBe(true);

      // 2. Write sample prompts & render run via @nicepro/client
      const p1 = await client.post<{ prompt: { id: string } }>("/api/prompts", {
        body: {
          slug: "daily-standup",
          title: "Daily Standup Summary",
          category: "work",
          template: "Summarize {{notes}} in 3 bullets.",
          variables: ["notes"],
          tags: ["work", "daily"],
        },
      });
      expect(p1.status).toBe(201);
      await client.post("/api/prompts/:id/render", {
        params: { id: p1.data.prompt.id },
        body: { variables: { notes: "Finished P10-P13" }, note: "p14-drill" },
      });

      // 3. Wait for automatic backup to trigger at least once
      await new Promise((r) => setTimeout(r, 450));
      const lastBackup = server.getLastBackup();
      expect(lastBackup).not.toBeNull();
      expect(lastBackup?.ok).toBe(true);
      const backupDir = lastBackup!.backupDir!;
      expect(fs.existsSync(backupDir)).toBe(true);

      // 4. Verify backup via CLI subprocess
      const verRes = spawnSync(
        process.execPath,
        [cliEntry, "migrate", "verify", backupDir, "--app", "prompts-vault"],
        { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
      );
      expect(verRes.status).toBe(0);
      const backupDigest = (
        JSON.parse(verRes.stdout) as { manifest: { canonicalDigest: string } }
      ).manifest.canonicalDigest;

      // 5. Restore backup into a brand-new isolated SQLite DB via CLI subprocess
      const restoreStateFile = path.join(drillRoot, "restore", "console-state.json");
      const saveRestore = spawnSync(
        process.execPath,
        [
          cliEntry,
          "profile",
          "save",
          "sqlite-restored",
          "--state",
          restoreStateFile,
          "--app",
          "prompts-vault",
          "--provider",
          "sqlite",
          "--dataset",
          "prompts-drill-restored",
          "--connection",
          `filePath=${restoreDbPath}`,
        ],
        { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
      );
      expect(saveRestore.status).toBe(0);

      const impRes = spawnSync(
        process.execPath,
        [
          cliEntry,
          "migrate",
          "import",
          "--state",
          restoreStateFile,
          "--profile",
          "sqlite-restored",
          "--bundle",
          backupDir,
          "--init-schema",
        ],
        { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
      );
      expect(impRes.status).toBe(0);

      // 6. Export restored DB & verify canonicalDigest matches backup byte-for-byte
      const reExp = spawnSync(
        process.execPath,
        [
          cliEntry,
          "migrate",
          "export",
          "--state",
          restoreStateFile,
          "--profile",
          "sqlite-restored",
          "--bundle",
          verifyExportDir,
        ],
        { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
      );
      expect(reExp.status).toBe(0);
      const restoredDigest = (
        JSON.parse(reExp.stdout) as { manifest: { canonicalDigest: string } }
      ).manifest.canonicalDigest;
      expect(restoredDigest).toBe(backupDigest);
    } finally {
      await server.close();
    }
  }, 30_000);
});
