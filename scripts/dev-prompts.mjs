import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { SqliteProvider } from "../packages/provider-sqlite/dist/index.js";
import { createKernelHttpApp, startNodeHttpServer } from "../packages/runtime-node/dist/index.js";
import { createPromptsKernel, initializePromptsSchema } from "../applications/prompts/dist/index.js";
import { FileBackedConsoleService, createConsoleApp } from "../apps/console/dist/index.js";

const dataDir = path.resolve(process.env.NICEPRO_DATA_DIR || "./tmp/prompts-dev");
const port = Number(process.env.NICEPRO_PORT || 18889);
const host = process.env.NICEPRO_HOST || "127.0.0.1";
const devToken = process.env.NICEPRO_API_TOKEN || `np_prompts_${crypto.randomBytes(12).toString("hex")}`;

fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, "prompts.sqlite");
const consoleStatePath = path.join(dataDir, "console-state.json");

const sqlite = new SqliteProvider({
  filePath: dbPath,
  backendId: "sqlite-prompts-dev",
  datasetId: "prompts-dev-sqlite",
});
await initializePromptsSchema(sqlite, "sqlite-family");

const authVerifier = {
  async verify(req) {
    const auth = req.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (token && token === devToken) {
      return { id: "dev-admin", scopes: ["read", "write", "admin", "nicepro.admin"] };
    }
    return null;
  },
};

const kernel = createPromptsKernel({
  sqlProvider: sqlite,
  profileId: "sqlite-prompts-dev",
  profileRevision: "rev-1",
});
const consoleService = new FileBackedConsoleService(consoleStatePath, async () => sqlite.describe());
if ((await consoleService.listProfiles()).length === 0) {
  await consoleService.saveProfile({
    id: "sqlite-prompts",
    appId: "prompts-vault",
    kind: "sql",
    provider: "sqlite",
    transport: "file",
    datasetId: "prompts-dev-sqlite",
    secretRef: "env:NICEPRO_DATA_DIR",
    secretConfigured: true,
  });
  await consoleService.diagnoseProfile("sqlite-prompts");
  await consoleService.activateProfile("sqlite-prompts", "prompts-dev-sqlite");
}

const rootApp = new Hono();
rootApp.route("/", createConsoleApp({ service: consoleService, authVerifier }));
rootApp.route("/", createKernelHttpApp({ kernel, authVerifier }));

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

console.log(`nicePro Prompts Vault dev server listening on ${server.url}`);
console.log(`  一键打开控制台 : ${server.url}/console?token=${devToken}`);
console.log(`  API health    : ${server.url}/health`);
console.log(`  Data dir      : ${dataDir}`);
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
