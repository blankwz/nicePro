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
import type { ApplicationKernel, RouteSpec } from "@nicepro/query";
import { KernelHost } from "./kernel-host.js";

export * from "./kernel-host.js";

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

export type NodeServerOptions =
  | {
      readonly kernel: ApplicationKernel;
      readonly host?: undefined;
      readonly routes?: readonly RouteSpec[];
      readonly authVerifier: AuthVerifier;
    }
  | {
      readonly host: KernelHost;
      readonly kernel?: undefined;
      readonly routes?: readonly RouteSpec[];
      readonly authVerifier: AuthVerifier;
    };

export function createKernelHttpApp(options: NodeServerOptions): Hono {
  const { authVerifier } = options;
  const host = options.host;
  const staticKernel = options.kernel;
  const app = new Hono();

  app.get("/health", (c) => {
    if (host) {
      const st = host.getStatus();
      return c.json({
        ok: true,
        runtime: "node",
        specVersion: SPEC_VERSION,
        appId: st.appId,
        activeProfileId: st.profileId,
        provider: st.provider,
        maintenanceMode: st.maintenanceMode,
      });
    }
    return c.json({
      ok: true,
      runtime: "node",
      specVersion: SPEC_VERSION,
      appId: staticKernel!.appId,
    });
  });

  app.get("/capabilities", async (c) => {
    const principal = await authVerifier.verify(c.req.raw);
    if (!principal) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401);
    }
    if (host) {
      const slot = host.current();
      if (!slot) {
        return c.json(
          { error: { code: "UNAVAILABLE", message: "No active data source profile" } },
          503,
        );
      }
      const desc = await slot.kernel.describeBackend();
      return c.json({
        appId: slot.kernel.appId,
        profileId: slot.kernel.profileId,
        profileRevision: slot.kernel.profileRevision,
        backend: desc,
      });
    }
    const desc = await staticKernel!.describeBackend();
    return c.json({
      appId: staticKernel!.appId,
      profileId: staticKernel!.profileId,
      profileRevision: staticKernel!.profileRevision,
      backend: desc,
    });
  });

  const routeList = options.routes ?? (host ? host.current()?.kernel.routes ?? [] : staticKernel!.routes);

  for (const route of routeList) {
    const method = route.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete" | "head";
    const isWrite = method === "post" || method === "put" || method === "patch" || method === "delete";

    const registerMethod = method === "head" ? "get" : method;
    app[registerMethod](route.path, async (c) => {
      try {
        const verified = await authVerifier.verify(c.req.raw);
        const principal = verified ?? (route.public ? { id: "anonymous", scopes: ["public"] } : null);
        if (!principal) {
          throw new NiceProError({ code: "UNAUTHORIZED", message: "Authentication required" });
        }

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

        const requestId = c.req.header("x-request-id") ?? crypto.randomUUID();
        const ifMatch = c.req.header("if-match");
        const idempotencyKey = c.req.header("idempotency-key");
        const params = c.req.param();
        const query = c.req.query();

        const executeWithKernel = async (kernel: ApplicationKernel) => {
          const ctx: ExecutionContext = {
            appId: kernel.appId,
            profileId: kernel.profileId,
            profileRevision: kernel.profileRevision,
            requestId,
            principal,
            signal: c.req.raw.signal,
          };
          return kernel.executeOperation(
            route.operation,
            {
              params,
              query,
              body,
              ...(ifMatch !== undefined ? { ifMatch } : {}),
              ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
            },
            ctx,
          );
        };

        const res = host
          ? await host.trackRequest(isWrite, (slot) => executeWithKernel(slot.kernel))
          : await executeWithKernel(staticKernel!);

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
  return new Promise((resolve, reject) => {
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
    server.on("error", (err: Error) => {
      reject(err);
    });
  });
}
