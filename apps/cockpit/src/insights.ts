import type { Hono } from "hono";
import { cfFetch, cfRawFetch, getCredentials } from "./cf.js";
import { getProjectById, type ProjectProfile } from "./store.js";

export interface ProjectDomain {
  url: string;
  hostname: string;
  source: "manifest" | "cloudflare-custom" | "workers-dev";
}

export function normalizeProjectUrl(value: string): string | null {
  const raw = value.trim();
  if (!raw || /\s/.test(raw)) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || !url.hostname) return null;
    return url.href;
  } catch { return null; }
}

type JsonReader = (endpoint: string) => Promise<unknown>;

export async function discoverProjectDomains(
  project: Pick<ProjectProfile, "worker_name" | "custom_domain">,
  read: JsonReader = cfFetch,
) {
  const domains: ProjectDomain[] = [];
  const warnings: string[] = [];
  const add = (raw: string, source: ProjectDomain["source"]) => {
    const url = normalizeProjectUrl(raw);
    if (url && !domains.some((domain) => domain.url === url)) domains.push({ url, hostname: new URL(url).hostname, source });
  };
  if (project.custom_domain) {
    if (normalizeProjectUrl(project.custom_domain)) add(project.custom_domain, "manifest");
    else warnings.push("项目填写的访问地址格式无效");
  }
  if (!project.worker_name) return { domains, primary: domains[0] || null, warnings };

  const worker = encodeURIComponent(project.worker_name);
  const results = await Promise.allSettled([
    read(`/accounts/{account_id}/workers/domains?service=${worker}`),
    read("/accounts/{account_id}/workers/subdomain"),
    read(`/accounts/{account_id}/workers/scripts/${worker}/subdomain`),
  ]);
  const custom = results[0].status === "fulfilled" ? results[0].value as Array<{ service?: string; environment?: string; hostname?: string; enabled?: boolean }> : [];
  for (const domain of Array.isArray(custom) ? custom : []) {
    if (domain.service !== project.worker_name || domain.enabled === false || (domain.environment && domain.environment !== "production")) continue;
    if (domain.hostname && /^[a-z\d.-]+$/i.test(domain.hostname)) add(`https://${domain.hostname}`, "cloudflare-custom");
  }
  const account = results[1].status === "fulfilled" ? results[1].value as { subdomain?: string } : null;
  const script = results[2].status === "fulfilled" ? results[2].value as { enabled?: boolean } : null;
  if (script?.enabled === true && account?.subdomain && /^[a-z\d-]+$/i.test(account.subdomain) && /^[a-z\d_-]+$/i.test(project.worker_name)) {
    add(`https://${project.worker_name}.${account.subdomain}.workers.dev`, "workers-dev");
  }
  results.forEach((result, index) => {
    if (result.status === "rejected") warnings.push(`${["自定义域名", "账号子域名", "Worker 访问开关"][index]}读取失败：${String(result.reason instanceof Error ? result.reason.message : result.reason)}`);
  });
  return { domains, primary: domains[0] || null, warnings };
}

export async function summarizeR2Objects(
  bucket: string,
  read: (endpoint: string) => Promise<Response> = cfRawFetch,
  pageLimit = 20,
) {
  const prefixes = new Map<string, { prefix: string; count: number; bytes: number }>();
  let cursor = "";
  let objectCount = 0;
  let storageBytes = 0;
  let complete = false;
  for (let page = 0; page < pageLimit; page++) {
    const params = new URLSearchParams({ per_page: "1000" });
    if (cursor) params.set("cursor", cursor);
    const response = await read(`/accounts/{account_id}/r2/buckets/${encodeURIComponent(bucket)}/objects?${params}`);
    const body = await response.json() as {
      success?: boolean;
      result?: Array<{ key: string; size: number | string }>;
      result_info?: { cursor?: string; is_truncated?: boolean };
      errors?: Array<{ message?: string }>;
    };
    if (!response.ok || body.success === false || !Array.isArray(body.result)) throw new Error(body.errors?.[0]?.message || `R2 对象清单读取失败 (HTTP ${response.status})`);
    for (const object of body.result) {
      const size = Number(object.size);
      if (!Number.isFinite(size) || size < 0) throw new Error("R2 返回了无效的对象大小");
      const prefix = object.key.includes("/") ? `${object.key.split("/")[0]}/` : "";
      const group = prefixes.get(prefix) || { prefix, count: 0, bytes: 0 };
      group.count++;
      group.bytes += size;
      prefixes.set(prefix, group);
      objectCount++;
      storageBytes += size;
    }
    if (!body.result_info?.is_truncated) { complete = true; break; }
    const next = body.result_info.cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return {
    object_count: objectCount,
    storage_bytes: storageBytes,
    prefixes: [...prefixes.values()].sort((a, b) => b.bytes - a.bytes),
    complete,
    source: "object-list" as const,
    captured_at: new Date().toISOString(),
  };
}

const cache = new Map<string, { expires: number; pending: Promise<unknown> }>();
export function clearInsightCache(): void { cache.clear(); }
export function invalidateR2Summaries(): void {
  for (const key of cache.keys()) if (key.startsWith("r2:")) cache.delete(key);
}
function cached<T>(key: string, refresh: boolean, read: () => Promise<T>): Promise<T> {
  const existing = cache.get(key);
  if (!refresh && existing && existing.expires > Date.now()) return existing.pending as Promise<T>;
  const entry = { expires: Date.now() + 60_000, pending: Promise.resolve().then(read) };
  cache.set(key, entry);
  entry.pending.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
  return entry.pending;
}

export function registerInsightRoutes(app: Hono): void {
  app.get("/api/projects/:id/domains", async (c) => {
    const project = getProjectById(c.req.param("id"));
    if (!project) return c.json({ ok: false, error: "项目不存在" }, 404);
    // The manifest stays user-owned; discovered addresses are read-only runtime metadata.
    const { accountId } = await getCredentials();
    const result = await cached(`domains:${accountId}:${project.worker_name}:${project.custom_domain}`, c.req.query("refresh") === "1", () => discoverProjectDomains(project));
    return c.json({ ok: true, ...result });
  });
  app.get("/api/r2/:bucket/summary", async (c) => {
    const { accountId } = await getCredentials();
    const bucket = c.req.param("bucket");
    const result = await cached(`r2:${accountId}:${bucket}`, c.req.query("refresh") === "1", () => summarizeR2Objects(bucket));
    return c.json({ ok: true, ...result });
  });
}
