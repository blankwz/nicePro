import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { cfFetch, cfGraphQL, cfRawFetch, getCredentials } from "./cf.js";
import { type StoredLogEntry, appendLogEntry, queryStoredLogs } from "./store.js";

function normalizeTailEvent(worker: string, rawText: string): StoredLogEntry | null {
  try {
    const msg = JSON.parse(rawText) as Record<string, unknown>;
    const outcome = String(msg.outcome || "ok");
    const exceptions = Array.isArray(msg.exceptions)
      ? (msg.exceptions as Array<{ name: string; message: string }>)
      : [];
    const logs = Array.isArray(msg.logs)
      ? (msg.logs as Array<{ level: string; message: unknown[] }>)
      : [];
    const ev = (msg.event || {}) as {
      request?: { method?: string; url?: string };
      response?: { status?: number };
      cron?: string;
    };
    const method = ev.request?.method || (ev.cron ? "CRON" : "EVENT");
    const url = ev.request?.url || ev.cron || "";
    const status = typeof ev.response?.status === "number" ? ev.response.status : null;
    const isError =
      outcome !== "ok" || exceptions.length > 0 || (status !== null && status >= 400);

    return {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      worker,
      timestamp: new Date(Number(msg.eventTimestamp) || Date.now()).toISOString(),
      outcome,
      is_error: isError,
      method,
      url,
      status,
      logs,
      exceptions,
      raw: msg,
    };
  } catch {
    return null;
  }
}

export function registerLogRoutes(app: Hono): void {
  /* ---- 本地归档历史日志查询 ---- */
  app.get("/api/logs/history", (c) => {
    const sp = new URL(c.req.url).searchParams;
    const rows = queryStoredLogs({
      worker: (sp.get("worker") || "").trim() || undefined,
      onlyErrors: sp.get("only_errors") === "1",
      q: (sp.get("q") || "").trim() || undefined,
      limit: Number(sp.get("limit") || "200") || 200,
    });
    return c.json({ ok: true, logs: rows });
  });

  /* ---- 24 小时 Worker 指标（GraphQL Analytics） ---- */
  app.get("/api/logs/:worker/metrics", async (c) => {
    const workerName = c.req.param("worker");
    const { accountId } = await getCredentials();
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 3600 * 1000);
    try {
      const data = await cfGraphQL<{
        viewer?: {
          accounts?: Array<{
            workersInvocationsAdaptive?: Array<{
              sum?: { requests?: number; errors?: number; subrequests?: number };
              quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number };
            }>;
          }>;
        };
      }>(
        `query WorkerMetrics($accountTag: String!, $scriptName: String!, $start: Time!, $end: Time!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              workersInvocationsAdaptive(
                limit: 100
                filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }
              ) {
                sum { requests errors subrequests }
                quantiles { cpuTimeP50 cpuTimeP99 }
              }
            }
          }
        }`,
        {
          accountTag: accountId,
          scriptName: workerName,
          start: start.toISOString(),
          end: end.toISOString(),
        }
      );
      const groups = data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
      let requests = 0;
      let errors = 0;
      let subrequests = 0;
      let cpuP50 = 0;
      let cpuP99 = 0;
      for (const g of groups) {
        requests += g.sum?.requests || 0;
        errors += g.sum?.errors || 0;
        subrequests += g.sum?.subrequests || 0;
        cpuP50 = Math.max(cpuP50, g.quantiles?.cpuTimeP50 || 0);
        cpuP99 = Math.max(cpuP99, g.quantiles?.cpuTimeP99 || 0);
      }
      return c.json({
        ok: true,
        window: "24h",
        requests,
        errors,
        error_rate: requests ? Number(((errors / requests) * 100).toFixed(2)) : 0,
        subrequests,
        cpu_p50_ms: Number((cpuP50 / 1000).toFixed(2)),
        cpu_p99_ms: Number((cpuP99 / 1000).toFixed(2)),
      });
    } catch (err) {
      return c.json({ ok: false, error: String(err) });
    }
  });

  /* ---- 实时 Tail（SSE + 自动落盘本地归档） ---- */
  app.get("/api/logs/:worker/stream", async (c) => {
    const rawWorker = c.req.param("worker");
    const workerName = encodeURIComponent(rawWorker);
    const tail = await cfFetch<{ id: string; url: string; expires_at: string }>(
      `/accounts/{account_id}/workers/scripts/${workerName}/tails`,
      { method: "POST", body: JSON.stringify({}) }
    );

    return streamSSE(c, async (stream) => {
      await stream.writeSSE({
        event: "status",
        data: JSON.stringify({ connected: true, tail_id: tail.id, expires_at: tail.expires_at }),
      });

      const ws = new WebSocket(tail.url, "trace-v1");
      let closed = false;

      const cleanup = async () => {
        if (closed) return;
        closed = true;
        try {
          ws.close();
        } catch {}
        await cfRawFetch(`/accounts/{account_id}/workers/scripts/${workerName}/tails/${tail.id}`, {
          method: "DELETE",
        }).catch(() => {});
      };

      stream.onAbort(() => {
        void cleanup();
      });

      await new Promise<void>((resolve) => {
        ws.addEventListener("open", () => {
          try {
            ws.send(JSON.stringify({ debug: true }));
          } catch {}
        });
        ws.addEventListener("message", async (ev) => {
          try {
            const text =
              typeof ev.data === "string"
                ? ev.data
                : Buffer.from(ev.data as ArrayBuffer).toString("utf-8");
            const entry = normalizeTailEvent(rawWorker, text);
            if (entry) {
              appendLogEntry(entry);
              await stream.writeSSE({ event: "log", data: JSON.stringify(entry) });
            }
          } catch {}
        });
        ws.addEventListener("close", () => resolve());
        ws.addEventListener("error", () => resolve());
      });

      await cleanup();
    });
  });
}
