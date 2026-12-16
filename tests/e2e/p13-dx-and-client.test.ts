import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVerifier } from "@nicepro/core";
import { createClient, NiceProClientError } from "@nicepro/client";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { createKernelHttpApp, startNodeHttpServer } from "@nicepro/runtime-node";
import { createPromptsKernel, initializePromptsSchema } from "@nicepro/app-prompts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const cliEntry = path.join(repoRoot, "apps", "cli", "dist", "index.js");

const cleanupPaths: string[] = [];
afterAll(() => {
  for (const p of cleanupPaths) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup handles
    }
  }
});

describe("P13: nicepro init scaffolder, gen client & @nicepro/client", () => {
  it("scaffolds demo-notes, refuses overwrite, typechecks & passes generated contract test, then cleans up", () => {
    const uniqueDir = path.join(repoRoot, "applications", "demo-notes");
    if (fs.existsSync(uniqueDir)) {
      fs.rmSync(uniqueDir, { recursive: true, force: true });
    }
    cleanupPaths.push(uniqueDir);

    // 1. Run `nicepro init demo-notes --dir <uniqueDir>`
    const initRes = spawnSync(
      process.execPath,
      [cliEntry, "init", "demo-notes", "--dir", uniqueDir],
      { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
    );
    expect(initRes.status).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as { ok: boolean; appId: string };
    expect(initJson.ok).toBe(true);
    expect(initJson.appId).toBe("demo-notes");

    // 2. Refuse to overwrite existing directory
    const overwriteRes = spawnSync(
      process.execPath,
      [cliEntry, "init", "demo-notes", "--dir", uniqueDir],
      { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
    );
    expect(overwriteRes.status).toBe(1);

    // 3. Verify Pure Web tsconfig ("types": []) & dual-dialect schema
    const tsconfig = JSON.parse(fs.readFileSync(path.join(uniqueDir, "tsconfig.json"), "utf8")) as {
      compilerOptions: { types: string[] };
    };
    expect(tsconfig.compilerOptions.types).toEqual([]);
    const schemaSrc = fs.readFileSync(path.join(uniqueDir, "src", "schema.ts"), "utf8");
    expect(schemaSrc).toContain("sqlite-family");
    expect(schemaSrc).toContain("postgres");
    expect(schemaSrc).toContain("deleted_at");
    expect(schemaSrc).toContain("np_revision");

    // 4. Build generated package with tsc
    const tscBin = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    const buildRes = spawnSync(process.execPath, [tscBin, "-p", path.join(uniqueDir, "tsconfig.json")], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(buildRes.status).toBe(0);

    // 5. Run generated contract test with vitest
    const vitestBin = path.join(repoRoot, "node_modules", "vitest", "vitest.mjs");
    const testFile = path.join(uniqueDir, "test", "demo-notes.test.ts");
    const testRes = spawnSync(process.execPath, [vitestBin, "run", testFile], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(testRes.status).toBe(0);
  }, 60_000);

  it("generates a pure-Web typed client via `nicepro gen client`", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p13-gen-"));
    cleanupPaths.push(tmpDir);
    const outFile = path.join(tmpDir, "prompts-client.ts");

    const res = spawnSync(
      process.execPath,
      [cliEntry, "gen", "client", "--app", "prompts-vault", "--out", outFile],
      { cwd: repoRoot, encoding: "utf8", timeout: 20_000 },
    );
    expect(res.status).toBe(0);
    const src = fs.readFileSync(outFile, "utf8");
    expect(src).toContain("createPromptsVaultClient");
    expect(src).toContain('from "@nicepro/client"');
    expect(src).toContain("promptList");
    expect(src).toContain("promptCreate");
    expect(src).not.toContain("node:");
  });

  it("drives @nicepro/app-prompts via @nicepro/client: CRUD, 401, 409 duplicate, and If-Match conflict", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p13-client-"));
    cleanupPaths.push(tmpDir);
    const provider = new SqliteProvider({
      filePath: path.join(tmpDir, "prompts.sqlite"),
      datasetId: "ds-p13-client",
    });
    await initializePromptsSchema(provider, "sqlite-family");

    const TOKEN = "p13_client_token";
    const authVerifier: AuthVerifier = {
      async verify(req) {
        if (req.headers.get("authorization") === `Bearer ${TOKEN}`) {
          return { id: "client-tester", scopes: ["read", "write"] };
        }
        return null;
      },
    };
    const kernel = createPromptsKernel({
      sqlProvider: provider,
      profileId: "sqlite-p13",
      profileRevision: "rev-1",
    });
    const app = createKernelHttpApp({ kernel, authVerifier });
    const server = await startNodeHttpServer(app, 0, "127.0.0.1");

    try {
      // 1. 401 Unauthorized without token
      const unauthClient = createClient({ baseUrl: server.url });
      await expect(unauthClient.get("/api/prompts")).rejects.toMatchObject({
        name: "NiceProClientError",
        status: 401,
        code: "UNAUTHORIZED",
      });

      // 2. Authenticated CRUD
      const client = createClient({ baseUrl: server.url, token: TOKEN });
      const created = await client.post<{ prompt: { id: string; slug: string; title: string } }>(
        "/api/prompts",
        {
          body: { slug: "client-p1", title: "Client Prompt", template: "Hello {{who}}" },
          idempotencyKey: "idem-p13-1",
        },
      );
      expect(created.status).toBe(201);
      expect(created.etag).toBeTruthy();
      const id = created.data.prompt.id;

      // 3. Duplicate slug -> 409 / CONSTRAINT error mapped cleanly to NiceProClientError
      try {
        await client.post("/api/prompts", {
          body: { slug: "client-p1", title: "Dup", template: "X" },
        });
        expect.unreachable("Should have rejected duplicate slug");
      } catch (err) {
        expect(err).toBeInstanceOf(NiceProClientError);
        expect((err as NiceProClientError).status).toBe(409);
      }

      // 4. PATCH with matching If-Match succeeds
      const patched = await client.patch<{ prompt: { title: string } }>("/api/prompts/:id", {
        params: { id },
        ifMatch: created.etag!,
        body: { title: "Client Prompt Updated" },
      });
      expect(patched.status).toBe(200);
      expect(patched.data.prompt.title).toBe("Client Prompt Updated");

      // 5. PATCH with stale If-Match -> 409 CONFLICT
      await expect(
        client.patch("/api/prompts/:id", {
          params: { id },
          ifMatch: created.etag!,
          body: { title: "Stale Write" },
        }),
      ).rejects.toMatchObject({
        name: "NiceProClientError",
        status: 409,
        code: "CONFLICT",
      });

      // 6. Soft delete & restore
      const del = await client.delete("/api/prompts/:id", { params: { id } });
      expect(del.status).toBe(200);
      const restored = await client.post("/api/prompts/:id/restore", { params: { id } });
      expect(restored.status).toBe(200);
    } finally {
      await server.close();
      await provider.close();
    }
  });
});
