import {
  NiceProError,
  type ExecutionContext,
  type FileStorage,
  type StoredObjectMeta,
} from "@nicepro/core";

export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
  readonly httpMetadata?: { readonly contentType?: string };
  readonly customMetadata?: Readonly<Record<string, string>>;
  readonly body?: ReadableStream<Uint8Array>;
}

export interface R2BucketLike {
  put(
    key: string,
    value: Uint8Array | ReadableStream<Uint8Array>,
    options?: {
      httpMetadata?: { contentType?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string }): Promise<{ objects: R2ObjectLike[] }>;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes.byteLength);
  buf.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export class R2FileStorage implements FileStorage {
  constructor(private readonly bucket: R2BucketLike) {}

  private validateKey(key: string): string {
    if (!key || key.startsWith("/") || key.includes("..") || key.includes("\0")) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: `Unsafe R2 key "${key}"` });
    }
    return key;
  }

  public async put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: { readonly contentType: string; readonly maxBytes?: number },
    _ctx: ExecutionContext,
  ): Promise<StoredObjectMeta> {
    const safeKey = this.validateKey(key);
    let bytes: Uint8Array;
    if (body instanceof Uint8Array) {
      bytes = body;
    } else {
      const chunks: Uint8Array[] = [];
      const reader = body.getReader();
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (options.maxBytes !== undefined && total > options.maxBytes) {
          throw new NiceProError({ code: "VALIDATION_ERROR", message: "Upload exceeds maxBytes" });
        }
        chunks.push(value);
      }
      bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    }
    if (options.maxBytes !== undefined && bytes.byteLength > options.maxBytes) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: "Upload exceeds maxBytes" });
    }
    const sha256 = await sha256Hex(bytes);
    const createdAt = new Date().toISOString();
    await this.bucket.put(safeKey, bytes, {
      httpMetadata: { contentType: options.contentType },
      customMetadata: { sha256, createdAt },
    });
    return {
      key: safeKey,
      size: bytes.byteLength,
      sha256,
      contentType: options.contentType,
      createdAt,
    };
  }

  public async head(key: string, _ctx: ExecutionContext): Promise<StoredObjectMeta | null> {
    const obj = await this.bucket.head(this.validateKey(key));
    if (!obj) return null;
    return {
      key: obj.key,
      size: obj.size,
      sha256: obj.customMetadata?.sha256 ?? "",
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      createdAt: obj.customMetadata?.createdAt ?? obj.uploaded.toISOString(),
    };
  }

  public async get(
    key: string,
    _ctx: ExecutionContext,
  ): Promise<{ readonly meta: StoredObjectMeta; readonly body: ReadableStream<Uint8Array> } | null> {
    const obj = await this.bucket.get(this.validateKey(key));
    if (!obj || !obj.body) return null;
    return {
      meta: {
        key: obj.key,
        size: obj.size,
        sha256: obj.customMetadata?.sha256 ?? "",
        contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
        createdAt: obj.customMetadata?.createdAt ?? obj.uploaded.toISOString(),
      },
      body: obj.body,
    };
  }

  public async delete(key: string, _ctx: ExecutionContext): Promise<boolean> {
    const safeKey = this.validateKey(key);
    const exists = await this.bucket.head(safeKey);
    if (!exists) return false;
    await this.bucket.delete(safeKey);
    return true;
  }

  public async list(prefix: string, _ctx: ExecutionContext): Promise<readonly StoredObjectMeta[]> {
    const res = await this.bucket.list(prefix ? { prefix } : undefined);
    return res.objects.map((obj) => ({
      key: obj.key,
      size: obj.size,
      sha256: obj.customMetadata?.sha256 ?? "",
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      createdAt: obj.customMetadata?.createdAt ?? obj.uploaded.toISOString(),
    }));
  }
}
