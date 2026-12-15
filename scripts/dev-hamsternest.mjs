import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { SqliteProvider } from "../packages/provider-sqlite/dist/index.js";
import { FilesystemFileStorage } from "../packages/storage-filesystem/dist/index.js";
import { createKernelHttpApp, startNodeHttpServer } from "../packages/runtime-node/dist/index.js";
import {
  createHamsterNestKernel,
  initializeHamsterNestSchema,
  verifyStoredApiToken,
} from "../applications/hamsternest/dist/index.js";
import { FileBackedConsoleService, createConsoleApp } from "../apps/console/dist/index.js";

const dataDir = path.resolve(process.env.NICEPRO_DATA_DIR || "./tmp/hamsternest-dev");
const port = Number(process.env.NICEPRO_PORT || 18888);
const host = process.env.NICEPRO_HOST || "127.0.0.1";
const devToken = process.env.NICEPRO_API_TOKEN || `np_dev_${crypto.randomBytes(12).toString("hex")}`;

fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, "hamsternest.sqlite");
const filesDir = path.join(dataDir, "files");
const consoleStatePath = path.join(dataDir, "console-state.json");

const sqlite = new SqliteProvider({
  filePath: dbPath,
  backendId: "sqlite-hamsternest-dev",
  datasetId: "hamsternest-dev-sqlite",
});
await initializeHamsterNestSchema(sqlite, "sqlite-family");

const fileStorage = new FilesystemFileStorage({ rootDir: filesDir });

const authVerifier = {
  async verify(req) {
    const auth = req.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return null;
    if (token === devToken) {
      return { id: "dev-admin", scopes: ["read", "write", "feed", "admin", "nicepro.admin"] };
    }
    return verifyStoredApiToken(sqlite, "sqlite-family", token);
  },
};

const kernel = createHamsterNestKernel({
  sqlProvider: sqlite,
  profileId: "sqlite-dev",
  profileRevision: "rev-1",
  fileStorage,
  verifyLogin: async (body) =>
    body.token === devToken
      ? { id: "dev-admin", scopes: ["read", "write", "feed", "admin", "nicepro.admin"] }
      : null,
});

const consoleService = new FileBackedConsoleService(consoleStatePath, async () => sqlite.describe());
if ((await consoleService.listProfiles()).length === 0) {
  await consoleService.saveProfile({
    id: "sqlite-local",
    appId: "hamsternest",
    kind: "sql",
    provider: "sqlite",
    transport: "file",
    datasetId: "hamsternest-dev-sqlite",
    secretRef: "env:NICEPRO_DATA_DIR",
    secretConfigured: true,
  });
  await consoleService.diagnoseProfile("sqlite-local");
  await consoleService.activateProfile("sqlite-local", "hamsternest-dev-sqlite");
}
const apiApp = createKernelHttpApp({ kernel, authVerifier });
const consoleApp = createConsoleApp({ service: consoleService, authVerifier });

const rootApp = new Hono();
rootApp.route("/", consoleApp);
rootApp.route("/", apiApp);

let server;
try {
  server = await startNodeHttpServer(rootApp, port, host);
} catch (err) {
  if (err && typeof err === "object" && err.code === "EADDRINUSE") {
    console.error(`Port ${host}:${port} is already in use. Set NICEPRO_PORT=<free-port> and retry.`);
    await sqlite.close();
    process.exit(1);
  }
  throw err;
}
console.log(`nicePro HamsterNest dev server listening on ${server.url}`);
console.log(`  一键打开控制台 : ${server.url}/console?token=${devToken}`);
console.log(`  API health    : ${server.url}/health`);
console.log(`  Data dir      : ${dataDir} (isolated, never touches G:\\AICODE\\202611_fav\\data)`);
if (!process.env.NICEPRO_API_TOKEN) {
  console.log(`  Dev token  : ${devToken} (ephemeral; pass NICEPRO_API_TOKEN to customize)`);
}

const shutdown = async () => {
  await server.close();
  await sqlite.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
