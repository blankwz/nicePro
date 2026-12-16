import type { AuthVerifier } from "@nicepro/core";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import { R2FileStorage, type R2BucketLike } from "@nicepro/storage-r2";
import { createWorkersKernelApp } from "@nicepro/runtime-workers";
import { createPromptsKernel, initializePromptsSchema } from "@nicepro/app-prompts";

export interface NiceProWorkerEnv {
  readonly NICEPRO_DB: D1DatabaseLike;
  readonly NICEPRO_FILES?: R2BucketLike;
  readonly NICEPRO_ADMIN_TOKEN: string;
  readonly NICEPRO_DATASET_ID?: string;
  readonly NICEPRO_PROFILE_ID?: string;
}

let schemaInitialized = false;

export default {
  async fetch(request: Request, env: NiceProWorkerEnv): Promise<Response> {
    const provider = new D1BindingProvider({
      db: env.NICEPRO_DB,
      backendId: "workers-d1-binding",
      datasetId: env.NICEPRO_DATASET_ID ?? "workers-d1-main",
    });

    if (!schemaInitialized) {
      await initializePromptsSchema(provider, "sqlite-family");
      schemaInitialized = true;
    }

    // Optional R2 file storage port ready for apps that use attachments
    const fileStorage = env.NICEPRO_FILES
      ? new R2FileStorage({ bucket: env.NICEPRO_FILES })
      : undefined;
    void fileStorage;

    const kernel = createPromptsKernel({
      sqlProvider: provider,
      profileId: env.NICEPRO_PROFILE_ID ?? "workers-d1",
      profileRevision: "rev-workers-1",
    });

    const authVerifier: AuthVerifier = {
      async verify(req) {
        const expected = env.NICEPRO_ADMIN_TOKEN;
        if (!expected) return null;
        const auth = req.headers.get("authorization") ?? "";
        if (auth === `Bearer ${expected}`) {
          return { id: "workers-admin", scopes: ["read", "write", "admin", "nicepro.admin"] };
        }
        return null;
      },
    };

    const app = createWorkersKernelApp({ kernel, authVerifier });
    return app.fetch(request);
  },
};
