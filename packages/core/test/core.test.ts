import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NiceProError,
  assertCapabilitiesSupported,
  createDefaultCapabilityMatrix,
  errorCodeToHttpStatus,
  isValidOperationId,
  parseSecretRef,
  redactString,
  redactValue,
} from "../src/index.js";

describe("@nicepro/core contracts", () => {
  it("never marks COMMIT_UNKNOWN as retryable", () => {
    const err = new NiceProError({
      code: "COMMIT_UNKNOWN",
      message: "Write timed out after socket send",
      retryable: true,
    });
    expect(err.retryable).toBe(false);
    expect(errorCodeToHttpStatus(err.code)).toBe(503);
  });

  it("rejects both unsupported and unverified capabilities", () => {
    const caps = createDefaultCapabilityMatrix({
      atomicBatch: "supported",
      compareAndSwap: "unverified",
      jsonRead: "unsupported",
    });

    expect(() => assertCapabilitiesSupported(["atomicBatch"], caps, "test-provider")).not.toThrow();

    expect(() =>
      assertCapabilitiesSupported(["atomicBatch", "compareAndSwap"], caps, "test-provider"),
    ).toThrowError(NiceProError);

    expect(() => assertCapabilitiesSupported(["jsonRead"], caps, "test-provider")).toThrowError(
      /jsonRead=unsupported/,
    );
  });

  it("validates operation IDs and secretRefs strictly", () => {
    expect(isValidOperationId("item.get")).toBe(true);
    expect(isValidOperationId("item.compareUpdate")).toBe(true);
    expect(isValidOperationId("BadOp")).toBe(false);
    expect(isValidOperationId("item.get;DROP TABLE")).toBe(false);

    expect(parseSecretRef("env:NICEPRO_PG_DSN")).toEqual({
      kind: "env",
      key: "NICEPRO_PG_DSN",
      raw: "env:NICEPRO_PG_DSN",
    });
    expect(parseSecretRef("binding:NICEPRO_DB").kind).toBe("binding");
    expect(parseSecretRef("secret:admin_token").kind).toBe("secret");

    expect(() => parseSecretRef("eval:process.exit()")).toThrowError(NiceProError);
    expect(() => parseSecretRef("env:../etc/passwd")).toThrowError(NiceProError);
    expect(() => parseSecretRef("postgres://user:pass@localhost/db")).toThrowError(NiceProError);
  });

  it("redacts DSN credentials, Bearer/Basic headers, Cookies, and sensitive keys", () => {
    const dsn = "postgres://admin:superSecret123@db.internal:5432/nicepro";
    expect(redactString(dsn)).toBe("postgres://***:[REDACTED]@db.internal:5432/nicepro");
    expect(redactString("Authorization: Bearer eyJhbGciOi.abc.def")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactString("Cookie: sid=abc; theme=dark")).toBe("Cookie: [REDACTED]");

    const redacted = redactValue({
      host: "db.internal",
      connectionString: dsn,
      apiToken: "cf-token-xyz",
      nested: {
        token_hash: "sha256:secret",
        safeField: "ok",
      },
    }) as Record<string, unknown>;

    expect(redacted.host).toBe("db.internal");
    expect(redacted.connectionString).toBe("[REDACTED]");
    expect(redacted.apiToken).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).token_hash).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).safeField).toBe("ok");
  });

  it("enforces core purity: zero business terms and zero Node-only imports", () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const srcDir = path.resolve(__dirname, "../src");
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));

    const forbiddenTerms = [
      "hamsternest",
      "hamster",
      "inbox",
      "triage",
      "warehouse",
      "better-sqlite3",
      "node:fs",
      "node:child_process",
      "from \"pg\"",
      "from 'pg'",
      "@libsql/client",
    ];

    for (const file of files) {
      const content = fs.readFileSync(path.join(srcDir, file), "utf8").toLowerCase();
      for (const term of forbiddenTerms) {
        expect(content, `${file} must not contain "${term}"`).not.toContain(term);
      }
    }
  });
});
