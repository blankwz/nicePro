import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { NiceProError, type ExecutionContext } from "@nicepro/core";
import { SqliteProvider } from "@nicepro/provider-sqlite";
import { SqlOutboxEventStore, applySchemaMigrations } from "@nicepro/query";
import { FilesystemFileStorage } from "@nicepro/storage-filesystem";
import { R2FileStorage, type R2BucketLike, type R2ObjectLike } from "@nicepro/storage-r2";

function makeCtx(): ExecutionContext {
  return {
    appId: "p5-test",
    profileId: "p5-sqlite",
    profileRevision: "rev-1",
    requestId: "req-p5",
    principal: { id: "worker-sys", scopes: ["admin"] },
    signal: new AbortController().signal,
  };
}

describe("P5: FileStorage (FS & R2), Outbox/Lease, Dedup & Schema Migrations", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p5-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stores, verifies SHA-256, streams, deletes files on FilesystemFileStorage and blocks path traversal", async () => {
    const storage = new FilesystemFileStorage({ rootDir: path.join(tmpDir, "fs-root") });
    const content = new TextEncoder().encode("binary-attachment-content-🚀");

    const meta = await storage.put(
      "items/item-1/hello.txt",
      content,
      { contentType: "text/plain", maxBytes: 1024 },
      makeCtx(),
    );
    expect(meta.size).toBe(content.byteLength);
    expect(meta.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Exceeding maxBytes rejected
    await expect(
      storage.put("items/big.bin", new Uint8Array(200), { contentType: "application/octet-stream", maxBytes: 100 }, makeCtx()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Path traversal blocked
    await expect(
      storage.put("../outside.txt", content, { contentType: "text/plain" }, makeCtx()),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Read stream back and verify bytes
    const got = await storage.get("items/item-1/hello.txt", makeCtx());
    expect(got).not.toBeNull();
    const reader = got!.body.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const merged = Buffer.concat(chunks);
    expect(merged.toString("utf8")).toBe("binary-attachment-content-🚀");

    const listed = await storage.list("items/", makeCtx());
    expect(listed.length).toBe(1);
    expect(await storage.delete("items/item-1/hello.txt", makeCtx())).toBe(true);
    expect(await storage.head("items/item-1/hello.txt", makeCtx())).toBeNull();
  });

  it("verifies R2FileStorage Web Crypto SHA-256 and key containment (local R2 bucket simulator)", async () => {
    const mem = new Map<string, { bytes: Uint8Array; obj: R2ObjectLike }>();
    const fakeBucket: R2BucketLike = {
      async put(key, val, opts) {
        const bytes = val instanceof Uint8Array ? val : new Uint8Array();
        const obj: R2ObjectLike = {
          key,
          size: bytes.byteLength,
          uploaded: new Date(),
          ...(opts?.httpMetadata ? { httpMetadata: opts.httpMetadata } : {}),
          ...(opts?.customMetadata ? { customMetadata: opts.customMetadata } : {}),
        };
        mem.set(key, { bytes, obj });
        return obj;
      },
      async head(key) {
        return mem.get(key)?.obj ?? null;
      },
      async get(key) {
        const entry = mem.get(key);
        if (!entry) return null;
        return {
          ...entry.obj,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(entry.bytes);
              controller.close();
            },
          }),
        };
      },
      async delete(key) {
        mem.delete(key);
      },
      async list(opts) {
        const objects = [...mem.values()]
          .map((v) => v.obj)
          .filter((o) => !opts?.prefix || o.key.startsWith(opts.prefix));
        return { objects };
      },
    };

    const r2 = new R2FileStorage(fakeBucket);
    const meta = await r2.put("files/a.bin", new Uint8Array([1, 2, 3, 4]), { contentType: "application/octet-stream" }, makeCtx());
    expect(meta.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect((await r2.head("files/a.bin", makeCtx()))?.sha256).toBe(meta.sha256);
    await expect(r2.put("../evil", new Uint8Array([1]), { contentType: "text/plain" }, makeCtx())).rejects.toBeInstanceOf(NiceProError);
  });

  it("enforces atomic business+outbox commit, exclusive worker lease, crash recovery, dead-letter, and consumer dedup", async () => {
    const provider = new SqliteProvider({ filePath: path.join(tmpDir, "outbox.sqlite") });
    try {
      const outbox = new SqlOutboxEventStore(provider, "sqlite-family", 2);
      await outbox.init(makeCtx());
      await provider.execute(
        { sql: "CREATE TABLE biz_orders (id TEXT PRIMARY KEY, total INTEGER CHECK (total > 0))", params: [], operationId: "init", readOnly: false },
        makeCtx(),
      );

      // 1. Atomic business + outbox rollback when business write fails
      await expect(
        provider.atomicBatch(
          [
            {
              sql: "INSERT INTO biz_orders (id, total) VALUES (?, ?)",
              params: [
                { type: "id", value: "ord-bad" },
                { type: "int32", value: -5 },
              ],
              operationId: "order.create",
              readOnly: false,
            },
            outbox.buildEnqueueStatement({
              eventId: "evt-should-rollback",
              appId: "p5-test",
              topic: "order.created",
              payload: { orderId: "ord-bad" },
              createdAt: new Date().toISOString(),
            }),
          ],
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "CONSTRAINT" });

      expect((await outbox.claimBatch("worker-1", 10, 5000, makeCtx())).length).toBe(0);

      // 2. Atomic business + outbox commit
      await provider.atomicBatch(
        [
          {
            sql: "INSERT INTO biz_orders (id, total) VALUES (?, ?)",
            params: [
              { type: "id", value: "ord-1" },
              { type: "int32", value: 100 },
            ],
            operationId: "order.create",
            readOnly: false,
          },
          outbox.buildEnqueueStatement({
            eventId: "evt-1",
            appId: "p5-test",
            topic: "order.created",
            payload: { orderId: "ord-1" },
            createdAt: new Date().toISOString(),
          }),
        ],
        makeCtx(),
      );

      // 3. Competing workers: worker-1 claims lease, worker-2 gets empty batch
      const claimed1 = await outbox.claimBatch("worker-1", 10, 5000, makeCtx());
      expect(claimed1.length).toBe(1);
      const claimed2 = await outbox.claimBatch("worker-2", 10, 5000, makeCtx());
      expect(claimed2.length).toBe(0);

      // 4. Consumer deduplication: running twice executes side-effect only once
      let sideEffects = 0;
      const run1 = await outbox.runIdempotentConsumer(
        claimed1[0]!,
        "webhook-consumer",
        async () => {
          sideEffects++;
        },
        makeCtx(),
      );
      const run2 = await outbox.runIdempotentConsumer(
        claimed1[0]!,
        "webhook-consumer",
        async () => {
          sideEffects++;
        },
        makeCtx(),
      );
      expect(run1.executed).toBe(true);
      expect(run2.executed).toBe(false);
      expect(sideEffects).toBe(1);

      // 5. Fail twice -> moves to dead_letter
      await outbox.fail("evt-1", "worker-1", "attempt-1-fail", makeCtx());
      const retryClaim = await outbox.claimBatch("worker-2", 10, 5000, makeCtx());
      expect(retryClaim.length).toBe(1);
      await outbox.fail("evt-1", "worker-2", "attempt-2-fail", makeCtx());
      const afterDeadLetter = await outbox.claimBatch("worker-3", 10, 5000, makeCtx());
      expect(afterDeadLetter.length).toBe(0);

      const statusRow = await provider.execute<{ status: string }>(
        {
          sql: "SELECT status FROM np_outbox_events WHERE event_id = ?",
          params: [{ type: "id", value: "evt-1" }],
          operationId: "check",
          readOnly: true,
        },
        makeCtx(),
      );
      expect(statusRow.rows[0]!.status).toBe("dead_letter");

      // 6. Schema migrations idempotency & checksum mismatch rejection
      const migs = [
        {
          version: "0001_test",
          checksum: "sha256:abc",
          statements: {
            "sqlite-family": ["CREATE TABLE IF NOT EXISTS mig_test (id TEXT PRIMARY KEY)"],
            postgres: ["CREATE TABLE IF NOT EXISTS mig_test (id TEXT PRIMARY KEY)"],
          },
        },
      ];
      const firstRun = await applySchemaMigrations(provider, "sqlite-family", migs, makeCtx());
      expect(firstRun.applied).toEqual(["0001_test"]);
      const secondRun = await applySchemaMigrations(provider, "sqlite-family", migs, makeCtx());
      expect(secondRun.skipped).toEqual(["0001_test"]);

      await expect(
        applySchemaMigrations(
          provider,
          "sqlite-family",
          [{ ...migs[0]!, checksum: "sha256:TAMPERED" }],
          makeCtx(),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await provider.close();
    }
  });
});
