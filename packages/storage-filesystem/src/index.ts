import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  NiceProError,
  type ExecutionContext,
  type FileStorage,
  type StoredObjectMeta,
} from "@nicepro/core";

export interface FilesystemStorageOptions {
  readonly rootDir: string;
}

const META_SUFFIX = ".npmeta.json";

async function collectBytes(
  body: Uint8Array | ReadableStream<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    if (maxBytes !== undefined && body.byteLength > maxBytes) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Upload size ${body.byteLength} exceeds limit ${maxBytes}`,
      });
    }
    return body;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new NiceProError({
          code: "VALIDATION_ERROR",
          message: `Upload size exceeds limit ${maxBytes}`,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export class FilesystemFileStorage implements FileStorage {
  private readonly rootDir: string;

  constructor(options: FilesystemStorageOptions) {
    this.rootDir = path.resolve(options.rootDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveSafePath(key: string): string {
    if (!key || key.startsWith("/") || key.startsWith("\\") || key.includes("..") || key.includes("\0")) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Unsafe storage key "${key}"`,
      });
    }
    const target = path.resolve(this.rootDir, key);
    if (!target.startsWith(this.rootDir + path.sep) && target !== this.rootDir) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Storage key "${key}" escapes configured root directory`,
      });
    }
    return target;
  }

  public async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: { readonly contentType: string; readonly maxBytes?: number },
    _ctx: ExecutionContext,
  ): Promise<StoredObjectMeta> {
    const target = this.resolveSafePath(key);
    const bytes = await collectBytes(body, options.maxBytes);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const meta: StoredObjectMeta = {
      key,
      size: bytes.byteLength,
      sha256,
      contentType: options.contentType,
      createdAt: new Date().toISOString(),
    };

    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmpFile = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpFile, bytes);
      fs.renameSync(tmpFile, target);
      fs.writeFileSync(`${target}${META_SUFFIX}`, JSON.stringify(meta, null, 2), "utf8");
      return meta;
    } catch (err) {
      if (fs.existsSync(tmpFile)) {
        fs.rmSync(tmpFile, { force: true });
      }
      throw new NiceProError({
        code: "INTERNAL_ERROR",
        message: `Failed to store file "${key}"`,
        cause: err,
      });
    }
  }

  public async head(key: string, _ctx: ExecutionContext): Promise<StoredObjectMeta | null> {
    const target = this.resolveSafePath(key);
    if (!fs.existsSync(target)) return null;
    const metaPath = `${target}${META_SUFFIX}`;
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, "utf8")) as StoredObjectMeta;
    }
    const bytes = fs.readFileSync(target);
    return {
      key,
      size: bytes.byteLength,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      contentType: "application/octet-stream",
      createdAt: fs.statSync(target).mtime.toISOString(),
    };
  }

  public async get(
    key: string,
    ctx: ExecutionContext,
  ): Promise<{ readonly meta: StoredObjectMeta; readonly body: ReadableStream<Uint8Array> } | null> {
    const meta = await this.head(key, ctx);
    if (!meta) return null;
    const target = this.resolveSafePath(key);
    const nodeStream = fs.createReadStream(target);
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    return { meta, body: webStream };
  }

  public async delete(key: string, _ctx: ExecutionContext): Promise<boolean> {
    const target = this.resolveSafePath(key);
    if (!fs.existsSync(target)) return false;
    fs.rmSync(target, { force: true });
    fs.rmSync(`${target}${META_SUFFIX}`, { force: true });
    return true;
  }

  public async list(prefix: string, ctx: ExecutionContext): Promise<readonly StoredObjectMeta[]> {
    const results: StoredObjectMeta[] = [];
    const walk = async (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (!entry.name.endsWith(META_SUFFIX) && !entry.name.endsWith(".tmp")) {
          const rel = path.relative(this.rootDir, full).replace(/\\/g, "/");
          if (!prefix || rel.startsWith(prefix)) {
            const meta = await this.head(rel, ctx);
            if (meta) results.push(meta);
          }
        }
      }
    };
    await walk(this.rootDir);
    return results.sort((a, b) => a.key.localeCompare(b.key));
  }
}
