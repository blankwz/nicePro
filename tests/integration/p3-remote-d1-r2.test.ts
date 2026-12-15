import { describe, expect, it } from "vitest";
import type { ExecutionContext } from "@nicepro/core";
import { D1RestProvider } from "@nicepro/provider-d1";

function makeCtx(): ExecutionContext {
  return {
    appId: "nicepro-remote-test",
    profileId: "remote-cf",
    profileRevision: "rev-1",
    requestId: "req-cf-1",
    principal: { id: "ci-remote", scopes: ["read", "write"] },
    signal: new AbortController().signal,
  };
}

const cfAccountId = process.env.NICEPRO_CF_ACCOUNT_ID;
const cfD1DbId = process.env.NICEPRO_D1_TEST_DATABASE_ID;
const cfApiToken = process.env.NICEPRO_CF_D1_API_TOKEN;
const hasRemoteD1Rest = Boolean(cfAccountId && cfD1DbId && cfApiToken);

const remoteWorkerUrl = process.env.NICEPRO_REMOTE_WORKER_URL;
const remoteWorkerToken = process.env.NICEPRO_REMOTE_WORKER_TOKEN;
const hasRemoteWorker = Boolean(remoteWorkerUrl && remoteWorkerToken);

describe("P3/P5 [REMOTE CLOUDFLARE]: Real D1 REST, D1 Binding & R2 Bucket verification", () => {
  it.skipIf(!hasRemoteD1Rest)(
    "executes real SQL round-trip against dedicated remote Cloudflare D1 via D1RestProvider and refuses unverified atomicBatch",
    async () => {
      const provider = new D1RestProvider({
        accountId: cfAccountId!,
        databaseId: cfD1DbId!,
        apiToken: cfApiToken!,
        backendId: "d1-rest-remote-isolated",
        datasetId: "nicepro-isolated-test-d1",
      });

      const table = `np_remote_rest_${Date.now()}`;
      try {
        const desc = await provider.describe();
        expect(desc.provider).toBe("d1");
        expect(desc.transport).toBe("d1-rest");
        expect(desc.capabilities.atomicBatch).toBe("unverified");

        await expect(
          provider.atomicBatch(
            [{ sql: "SELECT 1", params: [], operationId: "rest.batch", readOnly: true }],
            makeCtx(),
          ),
        ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

        await provider.execute(
          {
            sql: `CREATE TABLE ${table} (id TEXT PRIMARY KEY, title TEXT NOT NULL, meta TEXT NOT NULL, flag INTEGER NOT NULL, big_num TEXT NOT NULL)`,
            params: [],
            operationId: "remote.ddl",
            readOnly: false,
          },
          makeCtx(),
        );

        await provider.execute(
          {
            sql: `INSERT INTO ${table} (id, title, meta, flag, big_num) VALUES (?, ?, ?, ?, ?)`,
            params: [
              { type: "id", value: "r1" },
              { type: "text", value: "远端 D1 REST 中文 🚀" },
              { type: "json", value: { ok: true, nested: [1, 2] } },
              { type: "boolean", value: true },
              { type: "int64", value: "9007199254740993" },
            ],
            operationId: "remote.insert",
            readOnly: false,
          },
          makeCtx(),
        );

        const sel = await provider.execute<Record<string, unknown>>(
          {
            sql: `SELECT id, title, meta, flag, big_num FROM ${table} WHERE id = ?`,
            params: [{ type: "id", value: "r1" }],
            operationId: "remote.select",
            readOnly: true,
          },
          makeCtx(),
        );
        expect(sel.rows.length).toBe(1);
        expect(sel.rows[0]?.title).toBe("远端 D1 REST 中文 🚀");
        expect(sel.rows[0]?.big_num).toBe("9007199254740993");
        expect(JSON.parse(String(sel.rows[0]?.meta))).toEqual({ ok: true, nested: [1, 2] });
      } finally {
        await provider
          .execute(
            { sql: `DROP TABLE IF EXISTS ${table}`, params: [], operationId: "remote.drop", readOnly: false },
            makeCtx(),
          )
          .catch(() => {});
        await provider.close();
      }
    },
    30000,
  );

  it.skipIf(!hasRemoteWorker)(
    "verifies real remote Cloudflare Workers D1BindingProvider (atomicBatch + rollback) and R2FileStorage (SHA-256 put/head/get/list/delete + HamsterNest upload)",
    async () => {
      const headers = {
        Authorization: `Bearer ${remoteWorkerToken!}`,
        "Content-Type": "application/json",
      };

      // 1. Live remote D1BindingProvider + R2FileStorage self-test endpoint on Cloudflare Workers
      const probeRes = await fetch(`${remoteWorkerUrl!}/_nicepro/remote-verify`, {
        method: "POST",
        headers,
      });
      expect(probeRes.status).toBe(200);
      const probeBody = (await probeRes.json()) as {
        d1: { provider: string; transport: string; interactiveTransactions: string; atomicBatchCommit: boolean; atomicBatchRollback: boolean };
        r2: { putSha256: string; headSha256: string; getMatches: boolean; listed: boolean; deleted: boolean; traversalBlocked: boolean };
      };
      expect(probeBody.d1.provider).toBe("d1");
      expect(probeBody.d1.transport).toBe("d1-binding");
      expect(probeBody.d1.interactiveTransactions).toBe("unsupported");
      expect(probeBody.d1.atomicBatchCommit).toBe(true);
      expect(probeBody.d1.atomicBatchRollback).toBe(true);

      expect(probeBody.r2.putSha256).toHaveLength(64);
      expect(probeBody.r2.headSha256).toBe(probeBody.r2.putSha256);
      expect(probeBody.r2.getMatches).toBe(true);
      expect(probeBody.r2.listed).toBe(true);
      expect(probeBody.r2.deleted).toBe(true);
      expect(probeBody.r2.traversalBlocked).toBe(true);

      // 2. Real HamsterNest API on Cloudflare Workers (remote D1 Binding + remote R2 Binding)
      const createRes = await fetch(`${remoteWorkerUrl!}/api/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          type: "link",
          title: "Remote Cloudflare D1 Item",
          content: `https://example.test/remote-cf-${Date.now()}`,
          tags: ["remote", "d1"],
          source: "web",
        }),
      });
      expect(createRes.status).toBe(201);

      const uploadRes = await fetch(`${remoteWorkerUrl!}/api/items/upload`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          filename: "remote-r2.txt",
          contentBase64: Buffer.from("hello-remote-cloudflare-r2", "utf8").toString("base64"),
          contentType: "text/plain",
        }),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { file: { key: string } };

      const dlRes = await fetch(`${remoteWorkerUrl!}/api/files/${encodeURIComponent(uploaded.file.key)}`, {
        headers: { Authorization: `Bearer ${remoteWorkerToken!}` },
      });
      expect(dlRes.status).toBe(200);
      expect(await dlRes.text()).toBe("hello-remote-cloudflare-r2");
    },
    30000,
  );
});
