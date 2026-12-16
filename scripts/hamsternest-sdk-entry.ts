import {
  D1BindingProvider,
  type D1DatabaseLike,
} from "../packages/provider-d1/src/binding.js";
import {
  R2FileStorage,
  type R2BucketLike,
} from "../packages/storage-r2/src/index.js";
import { createWorkersKernelApp } from "../packages/runtime-workers/src/index.js";
import {
  HAMSTERNEST_ENTITIES,
  HAMSTERNEST_ROUTES,
  appManifest,
  createHamsterNestKernel,
  initializeHamsterNestSchema,
  verifyStoredApiToken,
} from "../applications/hamsternest/src/index.js";
import type { AuthVerifier, Principal } from "../packages/core/src/index.js";

export {
  D1BindingProvider,
  R2FileStorage,
  createWorkersKernelApp,
  HAMSTERNEST_ENTITIES,
  HAMSTERNEST_ROUTES,
  appManifest,
  createHamsterNestKernel,
  initializeHamsterNestSchema,
  verifyStoredApiToken,
};
export type { D1DatabaseLike, R2BucketLike, AuthVerifier, Principal };

export interface CreateHamsterNestDataAppOptions {
  readonly db: D1DatabaseLike;
  readonly files?: R2BucketLike;
  readonly adminToken?: string;
  readonly datasetId?: string;
  readonly profileId?: string;
  readonly profileRevision?: string;
  readonly autoInitSchema?: boolean;
  readonly verifyRequest?: (req: Request) => Promise<Principal | null>;
}

const initializedDatabases = new WeakSet<object>();

/**
 * Creates a self-contained Web Fetch handler (Hono app) backed by nicePro's
 * D1BindingProvider + R2FileStorage + HamsterNest ApplicationKernel.
 * Zero Node dependencies; safe for Cloudflare Workers and standalone embedding.
 */
export async function createHamsterNestDataApp(options: CreateHamsterNestDataAppOptions) {
  const provider = new D1BindingProvider({
    db: options.db,
    backendId: "workers-hamsternest-d1",
    datasetId: options.datasetId ?? "hamsternest-d1-main",
  });

  if (options.autoInitSchema !== false && !initializedDatabases.has(options.db as object)) {
    await initializeHamsterNestSchema(provider, "sqlite-family");
    initializedDatabases.add(options.db as object);
  }

  const fileStorage = options.files ? new R2FileStorage({ bucket: options.files }) : undefined;

  const kernel = createHamsterNestKernel({
    sqlProvider: provider,
    profileId: options.profileId ?? "workers-hamsternest",
    profileRevision: options.profileRevision ?? "rev-sdk-1",
    ...(fileStorage ? { fileStorage } : {}),
    verifyLogin: async (body) =>
      options.adminToken && body.token === options.adminToken
        ? { id: "hamsternest-admin", scopes: ["read", "write", "feed", "admin", "nicepro.admin"] }
        : null,
  });

  const authVerifier: AuthVerifier = {
    async verify(req) {
      if (options.verifyRequest) {
        const custom = await options.verifyRequest(req);
        if (custom) return custom;
      }
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!token) return null;
      if (options.adminToken && token === options.adminToken) {
        return {
          id: "hamsternest-admin",
          scopes: ["read", "write", "feed", "admin", "nicepro.admin"],
        };
      }
      return verifyStoredApiToken(provider, "sqlite-family", token);
    },
  };

  const app = createWorkersKernelApp({ kernel, authVerifier });
  return {
    app,
    kernel,
    provider,
    fetch: (request: Request): Response | Promise<Response> => app.fetch(request),
  };
}
