import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CF_API = "https://api.cloudflare.com/client/v4";
const CF_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

export interface CfCredentials {
  token: string;
  accountId: string;
  accountName: string;
  source: "env" | "wrangler-oauth";
  expiresAt?: number;
  /** 账号列表：多账号时当前静默取第一个，调用方需要能感知并提示。 */
  accounts?: Array<{ id: string; name: string }>;
}

function findWranglerConfigPath(): string | null {
  const candidates = [
    path.join(os.homedir(), "AppData", "Roaming", "xdg.config", ".wrangler", "config", "default.toml"),
    path.join(os.homedir(), ".wrangler", "config", "default.toml"),
    path.join(os.homedir(), ".config", ".wrangler", "config", "default.toml"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function readWranglerConfig(): { token: string; expiresAt: number } {
  const p = findWranglerConfigPath();
  if (!p) return { token: "", expiresAt: 0 };
  const raw = fs.readFileSync(p, "utf-8");
  const tokMatch = raw.match(/oauth_token\s*=\s*"([^"]+)"/);
  const expMatch = raw.match(/expiration_time\s*=\s*"([^"]+)"/);
  const expiresAt = expMatch ? Date.parse(expMatch[1]) || 0 : 0;
  return { token: tokMatch ? tokMatch[1].trim() : "", expiresAt };
}

let refreshInFlight: Promise<void> | null = null;

async function refreshWranglerOAuth(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    // 利用 wrangler whoami 触发官方 OAuth refresh_token 刷新 default.toml
    const fallbackCwd = fs.existsSync("G:\\AICODE\\202611_fav\\worker")
      ? "G:\\AICODE\\202611_fav\\worker"
      : process.cwd();
    const isWin = process.platform === "win32";
    const file = isWin ? "cmd.exe" : "npx";
    const args = isWin ? ["/c", "npx", "wrangler", "whoami"] : ["wrangler", "whoami"];
    await execFileAsync(file, args, {
      cwd: fallbackCwd,
      timeout: 20_000,
    }).catch(() => {});
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

let cachedCreds: CfCredentials | null = null;

export function clearCredsCache() {
  cachedCreds = null;
}

export async function getCredentials(forceRefresh = false): Promise<CfCredentials> {
  const now = Date.now();
  if (
    cachedCreds &&
    !forceRefresh &&
    (!cachedCreds.expiresAt || cachedCreds.expiresAt - now > 90_000)
  ) {
    return cachedCreds;
  }

  const envToken = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  let token = envToken;
  let expiresAt = 0;
  const source: "env" | "wrangler-oauth" = envToken ? "env" : "wrangler-oauth";

  if (!envToken) {
    let w = readWranglerConfig();
    if (forceRefresh || (w.token && w.expiresAt > 0 && w.expiresAt - now < 120_000)) {
      await refreshWranglerOAuth();
      w = readWranglerConfig();
    }
    token = w.token;
    expiresAt = w.expiresAt;
  }

  if (!token) {
    throw new Error(
      "未检测到 Cloudflare 凭据：请先运行 `npx wrangler login`，或设置环境变量 CLOUDFLARE_API_TOKEN"
    );
  }

  let accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  let accountName = "";
  let accounts: Array<{ id: string; name: string }> | undefined;

  if (!accountId) {
    const res = await fetch(`${CF_API}/accounts?per_page=10`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && source === "wrangler-oauth" && !forceRefresh) {
      return getCredentials(true);
    }
    const data = (await res.json()) as {
      success?: boolean;
      result?: Array<{ id: string; name: string }>;
      errors?: Array<{ message: string }>;
    };
    if (!res.ok || !data.success || !data.result?.length) {
      const msg = data.errors?.[0]?.message || `HTTP ${res.status}`;
      throw new Error(`无法获取 Cloudflare Account ID（如 OAuth 已过期请重新 wrangler login）：${msg}`);
    }
    accountId = data.result[0].id;
    accountName = data.result[0].name;
    accounts = data.result.map((a) => ({ id: a.id, name: a.name }));
    if (data.result.length > 1) {
      console.warn(
        `[cf-cockpit] 检测到 ${data.result.length} 个 Cloudflare 账号，当前使用第一个「${accountName}」；如需指定请设置 CLOUDFLARE_ACCOUNT_ID`
      );
    }
  }

  cachedCreds = { token, accountId, accountName, source, expiresAt, accounts };
  return cachedCreds;
}

export async function cfFetch<T = unknown>(
  endpoint: string,
  init: RequestInit = {},
  _retried = false
): Promise<T> {
  const creds = await getCredentials();
  const url = endpoint.startsWith("http")
    ? endpoint
    : `${CF_API}${endpoint.replace("{account_id}", creds.accountId)}`;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${creds.token}`);
  if (init.body && !headers.has("Content-Type") && typeof init.body === "string") {
    headers.set("Content-Type", "application/json");
  }
  const resp = await fetch(url, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(25_000),
  });
  if (resp.status === 401 && creds.source === "wrangler-oauth" && !_retried) {
    await getCredentials(true);
    return cfFetch<T>(endpoint, init, true);
  }
  const json = (await resp.json().catch(() => null)) as {
    success?: boolean;
    result?: T;
    errors?: Array<{ code?: number; message?: string }>;
  } | null;
  if (!resp.ok || (json && json.success === false)) {
    const errMsg = json?.errors?.map((e) => e.message).join("; ") || `HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  return (json?.result ?? json) as T;
}

export async function cfRawFetch(
  endpoint: string,
  init: RequestInit = {},
  _retried = false
): Promise<Response> {
  const creds = await getCredentials();
  const url = endpoint.startsWith("http")
    ? endpoint
    : `${CF_API}${endpoint.replace("{account_id}", creds.accountId)}`;
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${creds.token}`);
  const resp = await fetch(url, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(30_000),
  });
  if (resp.status === 401 && creds.source === "wrangler-oauth" && !_retried) {
    await getCredentials(true);
    return cfRawFetch(endpoint, init, true);
  }
  return resp;
}

export async function cfGraphQL<T = unknown>(
  query: string,
  variables: Record<string, unknown>,
  _retried = false
): Promise<T> {
  const creds = await getCredentials();
  const resp = await fetch(CF_GRAPHQL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${creds.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status === 401 && creds.source === "wrangler-oauth" && !_retried) {
    await getCredentials(true);
    return cfGraphQL<T>(query, variables, true);
  }
  const body = (await resp.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (!resp.ok || body.errors?.length) {
    throw new Error(body.errors?.[0]?.message || `GraphQL HTTP ${resp.status}`);
  }
  return body.data as T;
}
