import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import {
  NiceProError,
  SPEC_VERSION,
  errorCodeToHttpStatus,
  redactValue,
  type AuthVerifier,
  type ExecutionContext,
  type RuntimeKind,
} from "@nicepro/core";
import type { ApplicationKernel } from "@nicepro/query";

export interface NodeHealthInfo {
  readonly ok: true;
  readonly runtime: RuntimeKind;
  readonly specVersion: typeof SPEC_VERSION;
  readonly appId?: string;
}

export function createNodeProbeApp(): Hono {
  const app = new Hono();
  app.get("/health", (c) => {
    const payload: NodeHealthInfo = {
      ok: true,
      runtime: "node",
      specVersion: SPEC_VERSION,
    };
    return c.json(payload);
  });
  return app;
}

export interface NodeServerOptions {
  readonly kernel: ApplicationKernel;
  readonly authVerifier: AuthVerifier;
}

export function createKernelHttpApp(options: NodeServerOptions): Hono {
  const { kernel, authVerifier } = options;
  const app = new Hono();

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      runtime: "node",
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

        const requestId = c.req.header("x-request-id") ?? crypto.randomUUID();
        const ctx: ExecutionContext = {
          appId: kernel.appId,
          profileId: kernel.profileId,
          profileRevision: kernel.profileRevision,
          requestId,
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

        if (res.etag) {
          c.header("ETag", res.etag);
        }
        if (res.contentType && (typeof res.data === "string" || res.data instanceof Uint8Array)) {
          const headers = new Headers({ "Content-Type": res.contentType });
          if (res.etag) headers.set("ETag", res.etag);
          const bodyInit = res.data instanceof Uint8Array ? new Uint8Array(res.data) : res.data;
          return new Response(bodyInit, { status: res.status, headers });
        }
        return c.json(res.data as object, res.status as 200);
      } catch (err) {
        if (err instanceof NiceProError) {
          const status = errorCodeToHttpStatus(err.code);
          return c.json(
            {
              error: {
                code: err.code,
                message: err.message,
                ...(err.details ? { details: redactValue(err.details) } : {}),
              },
            },
            status as 400,
          );
        }
        return c.json(
          { error: { code: "INTERNAL_ERROR", message: "Unexpected internal error" } },
          500,
        );
      }
    });
  }

  return app;
}

export interface RunningHttpServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

export async function startNodeHttpServer(
  app: Hono,
  port = 0,
  hostname = "127.0.0.1",
): Promise<RunningHttpServer> {
  return new Promise((resolve) => {
    const server = serve(
      {
        fetch: app.fetch,
        port,
        hostname,
      },
      (info: AddressInfo) => {
        resolve({
          url: `http://${hostname}:${info.port}`,
          port: info.port,
          close: () =>
            new Promise<void>((resClose, rejClose) => {
              server.close((err) => (err ? rejClose(err) : resClose()));
            }),
        });
      },
    );
  });
}
