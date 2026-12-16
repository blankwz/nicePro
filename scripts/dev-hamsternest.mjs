import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { DefaultSecretResolver } from "../packages/config/dist/index.js";
import {
  createSqlProviderFromProfile,
  diagnoseProfileWithFactory,
} from "../packages/provider-factory/dist/index.js";
import { FilesystemFileStorage } from "../packages/storage-filesystem/dist/index.js";
import {
  KernelHost,
  createKernelHttpApp,
  startNodeHttpServer,
} from "../packages/runtime-node/dist/index.js";
import {
  HAMSTERNEST_ROUTES,
  createHamsterNestKernel,
  initializeHamsterNestSchema,
  verifyStoredApiToken,
} from "../applications/hamsternest/dist/index.js";
import { FileBackedConsoleService, createConsoleApp } from "../apps/console/dist/index.js";

const dataDir = path.resolve(process.env.NICEPRO_DATA_DIR || "./tmp/hamsternest-dev");
const port = Number(process.env.NICEPRO_PORT || 18888);
const hostAddr = process.env.NICEPRO_HOST || "127.0.0.1";
const devToken = process.env.NICEPRO_API_TOKEN || `np_dev_${crypto.randomBytes(12).toString("hex")}`;

fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, "hamsternest.sqlite");
const filesDir = path.join(dataDir, "files");
const consoleStatePath = path.join(dataDir, "console-state.json");

const secretResolver = new DefaultSecretResolver({ env: process.env });
const fileStorage = new FilesystemFileStorage({ rootDir: filesDir });

const kernelHost = new KernelHost({
  appId: "hamsternest",
  secretResolver,
  createKernel: ({ sqlProvider, profileId, profileRevision }) =>
    createHamsterNestKernel({
      sqlProvider,
      profileId,
      profileRevision,
      fileStorage,
      verifyLogin: async (body) =>
        body.token === devToken
          ? { id: "dev-admin", scopes: ["read", "write", "feed", "admin", "nicepro.admin"] }
          : null,
    }),
});

const consoleService = new FileBackedConsoleService(
  consoleStatePath,
  (profile) => diagnoseProfileWithFactory(profile, secretResolver, { timeoutMs: 10_000 }),
  {
    diagnoseTimeoutMs: 10_000,
    activateFn: async (profile, confirmDatasetId, nextRevision) => {
      const res = await kernelHost.activate(profile, confirmDatasetId, nextRevision);
      return { description: res.description };
    },
    initSchemaFn: async (profile) => {
      const provider = await createSqlProviderFromProfile(profile, secretResolver);
      try {
        const desc = await provider.describe();
        const dialect = desc.provider === "postgres" ? "postgres" : "sqlite-family";
        await initializeHamsterNestSchema(provider, dialect);
        return { dialect };
      } finally {
        await provider.close().catch(() => undefined);
      }
    },
    onMaintenanceChange: (enabled) => kernelHost.setMaintenanceMode(enabled),
    getRuntimeStatus: () => kernelHost.getStatus(),
  },
);

if ((await consoleService.listProfiles()).length === 0) {
  const defaultProfile = await consoleService.saveProfile({
    id: "sqlite-local",
    appId: "hamsternest",
    kind: "sql",
    provider: "sqlite",
    transport: "native-file",
    datasetId: "hamsternest-dev-sqlite",
    connection: { filePath: dbPath, backendId: "sqlite-hamsternest-dev" },
    secretConfigured: false,
  });
  const initProvider = await createSqlProviderFromProfile(defaultProfile, secretResolver);
  try {
    await initializeHamsterNestSchema(initProvider, "sqlite-family");
  } finally {
    await initProvider.close();
  }
  await consoleService.diagnoseProfile("sqlite-local");
  await consoleService.activateProfile("sqlite-local", "hamsternest-dev-sqlite");
} else {
  const activeState = await consoleService.getActiveState();
  const profiles = await consoleService.listProfiles();
  const activeProf = profiles.find((p) => p.id === activeState.activeProfileId);
  if (activeProf) {
    await kernelHost.activate(activeProf, activeProf.datasetId, activeState.profileRevision);
  }
}

const authVerifier = {
  async verify(req) {
    const auth = req.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return null;
    if (token === devToken) {
      return { id: "dev-admin", scopes: ["read", "write", "feed", "admin", "nicepro.admin"] };
    }
    const slot = kernelHost.current();
    if (!slot) return null;
    return verifyStoredApiToken(slot.provider, slot.dialect, token);
  },
};

const apiApp = createKernelHttpApp({ host: kernelHost, routes: HAMSTERNEST_ROUTES, authVerifier });
const consoleApp = createConsoleApp({ service: consoleService, authVerifier, defaultAppId: "hamsternest" });

const rootApp = new Hono();
rootApp.route("/", consoleApp);
rootApp.route("/", apiApp);

let server;
try {
  server = await startNodeHttpServer(rootApp, port, hostAddr);
} catch (err) {
  if (err && typeof err === "object" && err.code === "EADDRINUSE") {
    console.error(`Port ${hostAddr}:${port} is already in use. Set NICEPRO_PORT=<free-port> and retry.`);
    await kernelHost.close();
    process.exit(1);
  }
  await kernelHost.close();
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
  await kernelHost.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
