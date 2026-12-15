import { Hono } from "hono";
import {
  NiceProError,
  SPEC_VERSION,
  createDefaultCapabilityMatrix,
  errorCodeToHttpStatus,
  redactValue,
  type AuthVerifier,
  type ExecutionContext,
} from "@nicepro/core";
import { D1BindingProvider, type D1DatabaseLike } from "@nicepro/provider-d1";
import type { ApplicationKernel } from "@nicepro/query";

export { D1BindingProvider, type D1DatabaseLike };

export function createWorkersKernelApp(options: {
  readonly kernel: ApplicationKernel;
  readonly authVerifier: AuthVerifier;
}): Hono {
  const { kernel, authVerifier } = options;
  const app = new Hono();

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      runtime: "workers",
      specVersion: SPEC_VERSION,
      appId: kernel.appId,
    });
  });

  app.get("/capabilities", async (c) => {
    const principal = await authVerifier.verify(c.req.raw);
    if (!principal) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401);
    }
    const desc = await kernel.describeBackend();
    return c.json({
      appId: kernel.appId,
      profileId: kernel.profileId,
      profileRevision: kernel.profileRevision,
      backend: desc,
    });
  });

  for (const route of kernel.routes) {
    const method = route.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
    app[method](route.path, async (c) => {
      try {
        const verified = await authVerifier.verify(c.req.raw);
        const principal = verified ?? (route.public ? { id: "anonymous", scopes: ["public"] } : null);
        if (!principal) {
          throw new NiceProError({ code: "UNAUTHORIZED", message: "Authentication required" });
        }
        const ctx: ExecutionContext = {
          appId: kernel.appId,
          profileId: kernel.profileId,
          profileRevision: kernel.profileRevision,
          requestId: c.req.header("x-request-id") ?? crypto.randomUUID(),
          principal,
          signal: c.req.raw.signal,
        };
        let body: unknown = undefined;
        if (method === "post" || method === "put" || method === "patch") {
          const ct = c.req.header("content-type") ?? "";
          if (ct.includes("application/json")) {
            const rawText = await c.req.text();
            if (rawText.trim().length > 0) {
              try {
                body = JSON.parse(rawText);
              } catch {
                throw new NiceProError({ code: "VALIDATION_ERROR", message: "Invalid JSON request body" });
              }
            }
          }
        }
        const ifMatch = c.req.header("if-match");
        const idempotencyKey = c.req.header("idempotency-key");
        const res = await kernel.executeOperation(
          route.operation,
          {
            params: c.req.param(),
            query: c.req.query(),
            body,
            ...(ifMatch !== undefined ? { ifMatch } : {}),
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          },
          ctx,
        );
        if (res.etag) c.header("ETag", res.etag);
        if (res.contentType && (typeof res.data === "string" || res.data instanceof Uint8Array)) {
          const headers = new Headers({ "Content-Type": res.contentType });
          if (res.etag) headers.set("ETag", res.etag);
          const bodyInit = res.data instanceof Uint8Array ? new Uint8Array(res.data) : res.data;
          return new Response(bodyInit, { status: res.status, headers });
        }
        return c.json(res.data as object, res.status as 200);
      } catch (err) {
        if (err instanceof NiceProError) {
          return c.json(
            {
              error: {
                code: err.code,
                message: err.message,
                ...(err.details ? { details: redactValue(err.details) } : {}),
              },
            },
            errorCodeToHttpStatus(err.code) as 400,
          );
        }
        return c.json({ error: { code: "INTERNAL_ERROR", message: "Unexpected internal error" } }, 500);
      }
    });
  }

  return app;
}

export function createWorkersProbeApp(): Hono {
  const app = new Hono();

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      runtime: "workers",
      specVersion: SPEC_VERSION,
      capabilities: createDefaultCapabilityMatrix({
        interactiveTransactions: "unsupported",
      }),
    });
  });

  return app;
}

const workerApp = createWorkersProbeApp();

export default {
  fetch(request: Request, env: unknown, ctx: unknown): Response | Promise<Response> {
    return workerApp.fetch(request, env as Record<string, unknown>, ctx as never);
  },
};
