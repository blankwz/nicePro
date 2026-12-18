import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 集中安全原语：被 index/versions/ai-bridge/sync/data 共用的校验与防护。
 * 根因设计：任何用户可控数据都不得以原始形态进入 shell 命令行、本地文件系统路径
 * 或跨源响应头。
 */

/** 进程内一次性令牌：同源页面可经 /api/sse-token 读取，跨站页面无法读取响应。 */
export const SSE_TOKEN = crypto.randomUUID();

/**
 * Origin/Referer 必须精确等于本服务自身 origin（http + 回环主机 + 端口）。
 * 不再宽松匹配主机名：本机其他端口的页面（如 http://127.0.0.1:3000）不再被信任。
 */
export function isLocalOrigin(raw: string, port: number | string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return false;
    const originPort = u.port || "80";
    return originPort === String(port);
  } catch {
    return false;
  }
}

/**
 * 部署说明文本白名单：仅允许中英文、数字、空格与少量无 shell 语义的标点。
 * 经过此校验的字符串即使拼入 cmd.exe 命令行也无法触发 & | < > " ' ` % ^ ! 等注入。
 */
export function validateDeployMessage(raw: string): string {
  const msg = raw.trim().slice(0, 200);
  if (!msg) return "";
  if (!/^[\w一-鿿 .,:;()\-_/\\]+$/.test(msg)) {
    throw new Error("部署说明包含不允许的字符（仅支持中英文、数字、空格与 .,:;()-_/\\ ）");
  }
  return msg;
}

/** 进入 wrangler 命令行的资源名（Worker / D1 / R2 bucket）仅允许字母数字与 - _。 */
export function isSafeIdentifier(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(name);
}

/**
 * R2 对象 key 拼接本地落盘路径：解析后必须仍位于 rootDir 之内，否则返回 null。
 * 阻断 `..` 段、反斜杠穿越（Windows）与绝对 key 逃逸。
 */
export function safeJoinLocalPath(rootDir: string, rel: string): string | null {
  const root = path.resolve(rootDir);
  const dest = path.resolve(rootDir, ...rel.split("/"));
  if (dest === root || dest.startsWith(root + path.sep)) return dest;
  return null;
}

/**
 * R2 同源代理响应头：非白名单位图一律 attachment 下载 + 严格 CSP + nosniff，
 * 阻断桶内存储型 HTML/SVG 在 cockpit 源下执行脚本（<img> 子资源不受 CSP/attachment 影响，图片预览仍可用）。
 */
export function r2ProxyHeaders(contentType: string): Headers {
  const headers = new Headers();
  headers.set("Content-Type", contentType || "application/octet-stream");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  const inlineImage = /^image\/(png|jpeg|gif|webp|bmp|avif)$/i;
  if (!inlineImage.test(contentType)) {
    headers.set("Content-Disposition", "attachment");
  }
  return headers;
}

/**
 * 解析本地已安装的 wrangler JS 入口，存在则直接以 node 运行（完全不经过 cmd.exe / shell）。
 * 不存在时返回 null，调用方回退到 npx（参数必须已经过白名单校验）。
 */
export function resolveLocalWrangler(cwd: string): string | null {
  const candidate = path.join(cwd, "node_modules", "wrangler", "bin", "wrangler.js");
  try {
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}
