import test from "node:test";
import assert from "node:assert/strict";
import { discoverProjectDomains, normalizeProjectUrl, summarizeR2Objects } from "../src/insights.js";

test("domain discovery preserves the configured address and discovers enabled production routes", async () => {
  const project = { worker_name: "my-worker", custom_domain: "app.example.com/path" };
  const result = await discoverProjectDomains(project, async (endpoint) => {
    if (endpoint.includes("/domains?")) return [
      { service: "my-worker", hostname: "custom.example.com", enabled: true, environment: "production" },
      { service: "other", hostname: "other.example.com", enabled: true },
      { service: "my-worker", hostname: "disabled.example.com", enabled: false },
      { service: "my-worker", hostname: "staging.example.com", enabled: true, environment: "staging" },
    ];
    if (endpoint.includes("/scripts/")) return { enabled: true, previews_enabled: false };
    return { subdomain: "my-account" };
  });
  assert.equal(result.primary?.url, "https://app.example.com/path");
  assert.deepEqual(result.domains.map((domain) => domain.source), ["manifest", "cloudflare-custom", "workers-dev"]);
  assert.equal(result.domains[2].url, "https://my-worker.my-account.workers.dev/");
});

test("disabled or unreadable workers.dev access does not produce a guessed public address", async () => {
  for (const mode of ["disabled", "error"]) {
    const result = await discoverProjectDomains({ worker_name: "private-worker", custom_domain: "" }, async (endpoint) => {
      if (endpoint.includes("/domains?")) return [];
      if (endpoint.includes("/scripts/")) {
        if (mode === "error") throw new Error("permission denied");
        return { enabled: false, previews_enabled: true };
      }
      return { subdomain: "my-account" };
    });
    assert.equal(result.primary, null);
    assert.equal(result.domains.length, 0);
    assert.equal(result.warnings.length, mode === "error" ? 1 : 0);
  }
});

test("Cloudflare failures preserve an explicit project address and report lookup failures", async () => {
  const result = await discoverProjectDomains({ worker_name: "my-worker", custom_domain: "https://app.example.com" }, async () => { throw new Error("network unavailable"); });
  assert.equal(result.primary?.hostname, "app.example.com");
  assert.equal(result.warnings.length, 3);
});

test("project addresses accept bare hostnames and reject executable or credential-bearing URLs", () => {
  assert.equal(normalizeProjectUrl("fav.example.com"), "https://fav.example.com/");
  for (const raw of ["javascript:alert(1)", "https://user:password@example.com", "not a hostname", ""]) assert.equal(normalizeProjectUrl(raw), null);
});

test("R2 totals follow all cursor pages and group object sizes without loading object bodies", async () => {
  const calls: string[] = [];
  const result = await summarizeR2Objects("my bucket", async (endpoint) => {
    calls.push(endpoint);
    return Response.json(calls.length === 1 ? {
      success: true, result: [{ key: "files/a.png", size: "100" }, { key: "root.txt", size: 7 }], result_info: { is_truncated: true, cursor: "next page" },
    } : { success: true, result: [{ key: "files/b.txt", size: 50 }, { key: "backups/db.json", size: 25 }], result_info: { is_truncated: false } });
  });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /cursor=next\+page/);
  assert.match(calls[0], /my%20bucket\/objects/);
  assert.equal(result.complete, true);
  assert.equal(result.object_count, 4);
  assert.equal(result.storage_bytes, 182);
  assert.deepEqual(result.prefixes, [{ prefix: "files/", count: 2, bytes: 150 }, { prefix: "backups/", count: 1, bytes: 25 }, { prefix: "", count: 1, bytes: 7 }]);
});

test("bounded R2 scans are marked partial and failed pages never become complete totals", async () => {
  const truncated = await summarizeR2Objects("bucket", async () => Response.json({ success: true, result: [{ key: "a", size: 5 }], result_info: { is_truncated: true, cursor: "more" } }), 1);
  assert.equal(truncated.complete, false);
  assert.equal(truncated.object_count, 1);
  await assert.rejects(summarizeR2Objects("bucket", async () => Response.json({ success: false, errors: [{ message: "access denied" }] }, { status: 403 })), /access denied/);
});
