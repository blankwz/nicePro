import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthVerifier, ExecutionContext } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { createKernelHttpApp, startNodeHttpServer } from "@nicepro/runtime-node";
import {
  createHamsterNestHttpConnector,
  createHamsterNestKernel,
  initializeHamsterNestSchema,
} from "@nicepro/app-hamsternest";

const FAV_DIR = process.env.NICEPRO_FAV_DIR ?? "G:\\AICODE\\202611_fav";
const FAV_PYTHON = path.join(FAV_DIR, ".venv", "Scripts", "python.exe");
const FAV_MAIN = path.join(FAV_DIR, "main.py");
const HAS_LIVE_FAV = fs.existsSync(FAV_PYTHON) && fs.existsSync(FAV_MAIN);

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`FastAPI did not become ready at ${url}: ${String(lastErr)}`);
}

async function stopChild(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.killed) return;
  proc.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function makeCtx(): ExecutionContext {
  return {
    appId: "hamsternest",
    profileId: "live-fastapi-parity",
    profileRevision: "rev-1",
    requestId: "req-parity-1",
    principal: { id: "parity-tester", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

describe("P6 [LIVE ISOLATED FASTAPI]: G:\\AICODE\\202611_fav parity & HTTP Connector verification", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-live-fav-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.skipIf(!HAS_LIVE_FAV)(
    "connects StandardHttpConnector to REAL isolated 202611_fav FastAPI, verifies parity against nicePro native SQLite, and proves nicePro runs after FastAPI stops",
    async () => {
      const isolatedDataDir = path.join(tmpDir, "fav-isolated-data");
      fs.mkdirSync(isolatedDataDir, { recursive: true });
      // Disposable synthetic test token in isolated temp dir ONLY (never touches G:\AICODE\202611_fav\data)
      const syntheticToken = "nicepro-isolated-parity-token-only";
      fs.writeFileSync(
        path.join(isolatedDataDir, "config.json"),
        JSON.stringify({ auth: { token: syntheticToken } }, null, 2),
        "utf8",
      );

      const favPort = await findFreePort();
      const favBaseUrl = `http://127.0.0.1:${favPort}`;
      const favProc = spawn(FAV_PYTHON, [FAV_MAIN], {
        cwd: FAV_DIR,
        env: {
          ...process.env,
          HAMSTER_HOST: "127.0.0.1",
          HAMSTER_PORT: String(favPort),
          HAMSTER_DATA_DIR: isolatedDataDir,
          PYTHONUTF8: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const sqlite = new SqliteProvider({ filePath: path.join(tmpDir, "nicepro-native.sqlite") });
      await initializeHamsterNestSchema(sqlite, "sqlite-family");
      const authVerifier: AuthVerifier = {
        async verify(req) {
          if (req.headers.get("authorization") === `Bearer ${syntheticToken}`) {
            return { id: "owner", scopes: ["read", "write", "feed", "admin"] };
          }
          return null;
        },
      };
      const kernel = createHamsterNestKernel({
        sqlProvider: sqlite,
        profileId: "nicepro-native-parity",
        profileRevision: "rev-1",
      });
      const niceProServer = await startNodeHttpServer(createKernelHttpApp({ kernel, authVerifier }), 0);

      try {
        await waitForHttpReady(`${favBaseUrl}/api/items`);

        // 1. Real HTTP Connector against REAL live FastAPI
        const connector = createHamsterNestHttpConnector({
          baseUrl: favBaseUrl,
          token: syntheticToken,
          allowedHosts: ["127.0.0.1"],
        });

        const payload = {
          type: "link",
          title: "Live FastAPI Parity Item",
          content: "https://example.test/live-fastapi-parity",
          tags: ["parity", "live"],
          note: "created via nicePro HTTP Connector",
          source: "extension",
          source_url: "https://example.test/live-fastapi-parity",
          source_person: "tester",
          published_at: "2026-12-15 16:00:00",
          meta: { custom_flag: true, crypt: { alg: "opaque-v1", ct: "Zm9v" } },
        };

        const connCreated = await connector.invoke<{ id: string; title: string }>(
          { operationId: "item.create", input: payload },
          makeCtx(),
        );
        expect(connCreated.data.id).toBeTruthy();
        expect(connCreated.data.title).toBe("Live FastAPI Parity Item");

        // Duplicate create against REAL live FastAPI must map to 409 CONFLICT with duplicate_of
        await expect(
          connector.invoke({ operationId: "item.create", input: payload }, makeCtx()),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          details: expect.objectContaining({ duplicate_of: connCreated.data.id }),
        });

        // List via HTTP Connector
        const connList = await connector.invoke<Array<{ id: string }>>(
          { operationId: "item.list", input: {} },
          makeCtx(),
        );
        expect(Array.isArray(connList.data)).toBe(true);
        expect(connList.data.some((it) => it.id === connCreated.data.id)).toBe(true);

        // 2. Side-by-side HTTP parity: same requests against BOTH live FastAPI and nicePro native SQLite
        const reqHeaders = {
          Authorization: `Bearer ${syntheticToken}`,
          "Content-Type": "application/json",
        };
        const parityPayload = {
          type: "note",
          title: "Parity Check Note",
          content: "Identical content for FastAPI vs nicePro parity check",
          tags: ["parity"],
          source: "web",
        };

        const [favPost, npPost] = await Promise.all([
          fetch(`${favBaseUrl}/api/items`, { method: "POST", headers: reqHeaders, body: JSON.stringify(parityPayload) }),
          fetch(`${niceProServer.url}/api/items`, { method: "POST", headers: reqHeaders, body: JSON.stringify(parityPayload) }),
        ]);
        // Legacy FastAPI POST /api/items returns 200; nicePro returns 201 (both 2xx with `{ item }`)
        expect(favPost.status).toBe(200);
        expect(npPost.status).toBe(201);

        // Duplicate 409 parity
        const [favDup, npDup] = await Promise.all([
          fetch(`${favBaseUrl}/api/items`, { method: "POST", headers: reqHeaders, body: JSON.stringify(parityPayload) }),
          fetch(`${niceProServer.url}/api/items`, { method: "POST", headers: reqHeaders, body: JSON.stringify(parityPayload) }),
        ]);
        expect(favDup.status).toBe(409);
        expect(npDup.status).toBe(409);

        // Feed JSON parity
        const [favFeed, npFeed] = await Promise.all([
          fetch(`${favBaseUrl}/api/feed.json`, { headers: { Authorization: `Bearer ${syntheticToken}` } }),
          fetch(`${niceProServer.url}/api/feed.json`, { headers: { Authorization: `Bearer ${syntheticToken}` } }),
        ]);
        expect(favFeed.status).toBe(200);
        expect(npFeed.status).toBe(200);
        const favFeedJson = (await favFeed.json()) as { items: unknown[] };
        const npFeedJson = (await npFeed.json()) as { items: unknown[] };
        expect(Array.isArray(favFeedJson.items)).toBe(true);
        expect(Array.isArray(npFeedJson.items)).toBe(true);

        // 3. Stop live FastAPI completely and prove nicePro native SQLite runs independently
        await stopChild(favProc);
        await expect(fetch(`${favBaseUrl}/api/items`)).rejects.toThrow();

        const npAfterStop = await fetch(`${niceProServer.url}/api/items`, {
          headers: { Authorization: `Bearer ${syntheticToken}` },
        });
        expect(npAfterStop.status).toBe(200);
        const npItems = (await npAfterStop.json()) as { items: Array<{ title: string }> };
        expect(npItems.items.some((i) => i.title === "Parity Check Note")).toBe(true);
      } finally {
        await stopChild(favProc);
        await niceProServer.close();
        await sqlite.close();
      }
    },
    30000,
  );
});
