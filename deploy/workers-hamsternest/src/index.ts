import type { AuthVerifier } from "@nicepro/core";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import { R2FileStorage, type R2BucketLike } from "@nicepro/storage-r2";
import { createWorkersKernelApp } from "@nicepro/runtime-workers";
import {
  createHamsterNestKernel,
  initializeHamsterNestSchema,
  verifyStoredApiToken,
} from "@nicepro/app-hamsternest";

export interface HamsterNestWorkerEnv {
  readonly NICEPRO_DB: D1DatabaseLike;
  readonly NICEPRO_FILES?: R2BucketLike;
  readonly NICEPRO_ADMIN_TOKEN: string;
  readonly NICEPRO_DATASET_ID?: string;
  readonly NICEPRO_PROFILE_ID?: string;
}

let schemaInitialized = false;

export default {
  async fetch(request: Request, env: HamsterNestWorkerEnv): Promise<Response> {
    const provider = new D1BindingProvider({
      db: env.NICEPRO_DB,
      backendId: "workers-hamsternest-d1",
      datasetId: env.NICEPRO_DATASET_ID ?? "hamsternest-d1-main",
    });

    if (!schemaInitialized) {
      await initializeHamsterNestSchema(provider, "sqlite-family");
      schemaInitialized = true;
    }

    const fileStorage = env.NICEPRO_FILES
      ? new R2FileStorage({ bucket: env.NICEPRO_FILES })
      : undefined;

    const kernel = createHamsterNestKernel({
      sqlProvider: provider,
      profileId: env.NICEPRO_PROFILE_ID ?? "workers-hamsternest",
      profileRevision: "rev-workers-1",
      ...(fileStorage ? { fileStorage } : {}),
      verifyLogin: async (body) =>
        env.NICEPRO_ADMIN_TOKEN && body.token === env.NICEPRO_ADMIN_TOKEN
          ? { id: "workers-admin", scopes: ["read", "write", "feed", "admin", "nicepro.admin"] }
          : null,
    });

    const authVerifier: AuthVerifier = {
      async verify(req) {
        const auth = req.headers.get("authorization") ?? "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!token) return null;
        if (env.NICEPRO_ADMIN_TOKEN && token === env.NICEPRO_ADMIN_TOKEN) {
          return {
            id: "workers-admin",
            scopes: ["read", "write", "feed", "admin", "nicepro.admin"],
          };
        }
        return verifyStoredApiToken(provider, "sqlite-family", token);
      },
    };

    const app = createWorkersKernelApp({ kernel, authVerifier });
    return app.fetch(request);
  },
};
