import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, describe, expect, it } from "vitest";
import { DefaultSecretResolver, validateConfigDocument } from "@nicepro/config";
import { verifyMigrationBundle } from "@nicepro/migration";
import { startNiceProServer, matchesCronExpression, type DeployConfig } from "@nicepro/cli";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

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
      // ignore Windows temp lock cleanup
    }
  }
});

describe("P12: nicepro serve production entry, observability, scheduled backup & Workers template", () => {
  it("validates DeploymentConfig schema and matches 5-field cron expressions", () => {
    const valid = validateConfigDocument({
      app: "prompts-vault",
      mode: "production",
      stateFile: "/data/console-state.json",
      listen: { host: "0.0.0.0", port: 18888 },
      files: { kind: "filesystem", rootDir: "/data/files" },
      adminTokenRef: "env:NICEPRO_ADMIN_TOKEN",
      backup: { cron: "0 3 * * *", outDir: "/data/backups", keep: 7 },
    });
    expect(valid.valid).toBe(true);
    expect(valid.kind).toBe("DeploymentConfig");

    const invalid = validateConfigDocument({
      kind: "DeploymentConfig",
      app: "prompts-vault",
      stateFile: "/data/console-state.json",
      listen: { host: "0.0.0.0", port: 18888 },
      adminTokenRef: "plaintext-not-allowed",
    });
    expect(invalid.valid).toBe(false);

    expect(matchesCronExpression("0 3 * * *", new Date(2026, 11, 16, 3, 0))).toBe(true);
    expect(matchesCronExpression("0 3 * * *", new Date(2026, 11, 16, 4, 0))).toBe(false);
    expect(matchesCronExpression("*/15 * * * *", new Date(2026, 11, 16, 12, 30))).toBe(true);
  });

  it("refuses to start in production mode without adminTokenRef", async () => {
    const dir = makeTempDir("nicepro-p12-notoken-");
    const cfg: DeployConfig = {
      app: "prompts-vault",
      mode: "production",
      stateFile: path.join(dir, "state.json"),
      listen: { host: "127.0.0.1", port: 0 },
    };
    await expect(startNiceProServer({ config: cfg })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("runs bootstrap mode -> activate -> /ready=200 -> /metrics -> scheduled backup with retention & zero log leakage", async () => {
    const dir = makeTempDir("nicepro-p12-serve-");
    const stateFile = path.join(dir, "console-state.json");
    const dbPath = path.join(dir, "prompts.sqlite");
    const backupDir = path.join(dir, "backups");
    const filesDir = path.join(dir, "files");
    const adminToken = "SuperSecretProdAdminToken98765";
    // Intentionally do NOT pre-initialize dbPath; verify Console `/admin/profiles/:id/init-schema` initializes it from zero.

    const logs: string[] = [];
    const resolver = new DefaultSecretResolver({
      env: { NICEPRO_ADMIN_TOKEN: adminToken },
    });

    const cfg: DeployConfig = {
      app: "prompts",
      mode: "production",
      stateFile,
      listen: { host: "127.0.0.1", port: 0 },
      files: { kind: "filesystem", rootDir: filesDir },
      adminTokenRef: "env:NICEPRO_ADMIN_TOKEN",
      backup: { intervalMs: 120, outDir: backupDir, keep: 2 },
    };

    const running = await startNiceProServer({
      config: cfg,
      secretResolver: resolver,
      logWriter: (line) => logs.push(line),
    });

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`,
    };

    try {
      // 1. Bootstrap mode checks
      const health = await fetch(`${running.url}/health`);
      expect(health.status).toBe(200);
      expect((await health.json() as { bootstrapMode: boolean }).bootstrapMode).toBe(true);

      const readyBoot = await fetch(`${running.url}/ready`);
      expect(readyBoot.status).toBe(503);

      const bizBoot = await fetch(`${running.url}/api/prompts`, { headers });
      expect(bizBoot.status).toBe(503);

      const consolePage = await fetch(`${running.url}/console`);
      expect(consolePage.status).toBe(200);
      const consoleHtml = await consolePage.text();
      // Default appId in Console form must match the served app, not hardcoded hamsternest
      expect(consoleHtml).toContain('id="f-app" required value="prompts-vault"');

      // /metrics requires admin scope
      const metricsUnauth = await fetch(`${running.url}/metrics`);
      expect(metricsUnauth.status).toBe(401);

      // 2. Save, diagnose, activate SQLite profile via Console API
      const saveRes = await fetch(`${running.url}/admin/profiles`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "sqlite-prod",
          appId: "prompts-vault",
          kind: "sql",
          provider: "sqlite",
          transport: "native-file",
          datasetId: "ds-p12-sqlite",
          connection: { filePath: dbPath },
          secretConfigured: false,
        }),
      });
      expect(saveRes.status).toBe(201);
      expect((await fetch(`${running.url}/admin/profiles/sqlite-prod/diagnose`, { method: "POST", headers })).status).toBe(200);
      const initSchemaRes = await fetch(`${running.url}/admin/profiles/sqlite-prod/init-schema`, {
        method: "POST",
        headers,
      });
      expect(initSchemaRes.status).toBe(200);
      expect(((await initSchemaRes.json()) as { ok: boolean; dialect: string }).dialect).toBe("sqlite-family");
      expect(
        (
          await fetch(`${running.url}/admin/profiles/sqlite-prod/activate`, {
            method: "POST",
            headers,
            body: JSON.stringify({ confirmDatasetId: "ds-p12-sqlite" }),
          })
        ).status,
      ).toBe(200);

      // 3. /ready is now 200 & business CRUD works
      const readyLive = await fetch(`${running.url}/ready`);
      expect(readyLive.status).toBe(200);
      expect((await readyLive.json() as { ready: boolean }).ready).toBe(true);

      const createRes = await fetch(`${running.url}/api/prompts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ slug: "p12-prompt", title: "Prod Prompt", template: "Hi {{name}}" }),
      });
      expect(createRes.status).toBe(201);

      // 4. Wait for scheduled backup interval to fire at least 3 times (keep: 2)
      await new Promise((r) => setTimeout(r, 600));
      const lastBackup = running.getLastBackup();
      expect(lastBackup).not.toBeNull();
      expect(lastBackup?.ok).toBe(true);

      const backupFolders = fs
        .readdirSync(backupDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      expect(backupFolders.length).toBeGreaterThanOrEqual(1);
      expect(backupFolders.length).toBeLessThanOrEqual(2);
      for (const folder of backupFolders) {
        const verified = verifyMigrationBundle({
          bundleDir: path.join(backupDir, folder),
          expectedAppId: "prompts-vault",
        });
        expect(verified.ok).toBe(true);
      }

      // Console active state includes lastBackup
      const profilesJson = (await (await fetch(`${running.url}/admin/profiles`, { headers })).json()) as {
        active: { lastBackup: { ok: boolean } | null };
      };
      expect(profilesJson.active.lastBackup?.ok).toBe(true);

      // /metrics returns Prometheus text
      const metricsRes = await fetch(`${running.url}/metrics`, { headers });
      expect(metricsRes.status).toBe(200);
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain("nicepro_active_backend_up 1");
      expect(metricsText).toContain("nicepro_backups_total");

      // Zero sensitive token leakage in structured logs
      const allLogs = logs.join("\n");
      expect(allLogs).not.toContain(adminToken);
      // Every log line is valid JSON
      for (const line of logs) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    } finally {
      await running.close();
    }
  });

  it("runs deploy/workers template CRUD inside REAL Miniflare workerd D1", async () => {
    const dir = makeTempDir("nicepro-p12-workers-");
    const bundledWorker = path.join(dir, "worker.mjs");
    await esbuild({
      entryPoints: [path.join(repoRoot, "deploy", "workers", "src", "index.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser", "import"],
      outfile: bundledWorker,
    });

    const mf = new Miniflare({
      modules: true,
      scriptPath: bundledWorker,
      d1Databases: { NICEPRO_DB: "p12-template-d1" },
      d1Persist: path.join(dir, "d1-persist"),
      r2Buckets: { NICEPRO_FILES: "p12-template-r2" },
      bindings: {
        NICEPRO_ADMIN_TOKEN: "workers_template_token",
        NICEPRO_DATASET_ID: "workers-template-ds",
      },
    });

    try {
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer workers_template_token",
      };
      const create = await mf.dispatchFetch("http://localhost/api/prompts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          slug: "workers-tpl-1",
          title: "Workers Template Prompt",
          template: "Deploy {{target}}",
        }),
      });
      expect(create.status).toBe(201);

      const list = await mf.dispatchFetch("http://localhost/api/prompts", { headers });
      expect(list.status).toBe(200);
      const body = (await list.json()) as { prompts: Array<{ slug: string }> };
      expect(body.prompts.some((p) => p.slug === "workers-tpl-1")).toBe(true);
    } finally {
      await mf.dispose();
    }
  }, 30_000);

  it("runs deploy/workers-hamsternest template CRUD & cross-zone search inside REAL Miniflare workerd D1 + R2", async () => {
    const dir = makeTempDir("nicepro-p12-workers-hamster-");
    const bundledWorker = path.join(dir, "hamster-worker.mjs");
    await esbuild({
      entryPoints: [path.join(repoRoot, "deploy", "workers-hamsternest", "src", "index.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser", "import"],
      outfile: bundledWorker,
    });

    const mf = new Miniflare({
      modules: true,
      scriptPath: bundledWorker,
      d1Databases: { NICEPRO_DB: "p12-hamster-d1" },
      d1Persist: path.join(dir, "d1-persist"),
      r2Buckets: { NICEPRO_FILES: "p12-hamster-r2" },
      bindings: {
        NICEPRO_ADMIN_TOKEN: "workers_hamster_token",
        NICEPRO_DATASET_ID: "workers-hamster-ds",
      },
    });

    try {
      const headers = {
        "Content-Type": "application/json",
        Authorization: "Bearer workers_hamster_token",
      };
      const cItem = await mf.dispatchFetch("http://localhost/api/items", {
        method: "POST",
        headers,
        body: JSON.stringify({
          type: "link",
          title: "Cloudflare Guide",
          content: "Workers D1 R2",
          tags: ["edge-tag-match"],
          source_url: "https://example.com/edge-url-match",
        }),
      });
      expect(cItem.status).toBe(201);

      const cInbox = await mf.dispatchFetch("http://localhost/api/inbox", {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "note", title: "Edge Inbox Note", content: "crosszone-needle" }),
      });
      expect(cInbox.status).toBe(201);

      const cTask = await mf.dispatchFetch("http://localhost/api/tasks", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Edge Task crosszone-needle", status: "todo" }),
      });
      expect(cTask.status).toBe(201);

      // Search by tag on items
      const sTag = await mf.dispatchFetch("http://localhost/api/search?q=edge-tag-match", { headers });
      expect(sTag.status).toBe(200);
      const sTagJson = (await sTag.json()) as { items: unknown[]; total: number };
      expect(sTagJson.items.length).toBe(1);

      // Cross-zone search hitting both inbox and tasks
      const sCross = await mf.dispatchFetch("http://localhost/api/search?q=crosszone-needle", { headers });
      expect(sCross.status).toBe(200);
      const sCrossJson = (await sCross.json()) as { inbox: unknown[]; tasks: unknown[]; total: number };
      expect(sCrossJson.inbox.length).toBe(1);
      expect(sCrossJson.tasks.length).toBe(1);
      expect(sCrossJson.total).toBe(2);
    } finally {
      await mf.dispose();
    }
  }, 30_000);
});
