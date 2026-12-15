import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NiceProError } from "@nicepro/core";
import {
  DefaultSecretResolver,
  assertRemoteLibSqlUrl,
  auditPlanDrafts,
  compileNamedSqlParams,
  extractNamedSqlParams,
  validateConfigDocument,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

describe("@nicepro/config SQL parameter compiler", () => {
  it("compiles named params to ? and $1 while skipping strings, comments, casts, and dollar quotes", () => {
    const sql = `
      -- comment with :ignored_line
      /* block with :ignored_block */
      SELECT id, ':not_a_param', 'it''s :also_not', ":quoted_col", $$:dollar_quoted$$
      FROM records
      WHERE id = :id
        AND payload = :payload::jsonb
        AND backup_id = :id
    `;

    const qmark = compileNamedSqlParams(sql, "qmark");
    expect(qmark.paramOrder).toEqual(["id", "payload", "id"]);
    expect(qmark.sql).toContain("':not_a_param'");
    expect(qmark.sql).toContain("'it''s :also_not'");
    expect(qmark.sql).toContain('":quoted_col"');
    expect(qmark.sql).toContain("$$:dollar_quoted$$");
    expect(qmark.sql).toContain("WHERE id = ?");
    expect(qmark.sql).toContain("payload = ?::jsonb");
    expect(qmark.sql).toContain("backup_id = ?");

    const dollar = compileNamedSqlParams(sql, "dollar");
    expect(dollar.paramOrder).toEqual(["id", "payload"]);
    expect(dollar.sql).toContain("WHERE id = $1");
    expect(dollar.sql).toContain("payload = $2::jsonb");
    expect(dollar.sql).toContain("backup_id = $1");

    expect(extractNamedSqlParams(sql)).toEqual(["id", "payload"]);
  });
});

describe("@nicepro/config SecretResolver & libSQL URL guard", () => {
  it("resolves env/binding/secret refs and rejects missing values", () => {
    const resolver = new DefaultSecretResolver({
      env: { DB_DSN: "postgres://u:p@localhost/test" },
      bindings: { TOKEN: "abc" },
      secrets: { API_KEY: "k123" },
    });

    expect(resolver.resolve("env:DB_DSN")).toBe("postgres://u:p@localhost/test");
    expect(resolver.resolve("binding:TOKEN")).toBe("abc");
    expect(resolver.resolve("secret:API_KEY")).toBe("k123");
    expect(() => resolver.resolve("env:MISSING_KEY")).toThrowError(NiceProError);
  });

  it("rejects local file: and :memory: URLs for remote libSQL", () => {
    expect(() => assertRemoteLibSqlUrl("file:local.db")).toThrowError(NiceProError);
    expect(() => assertRemoteLibSqlUrl(":memory:")).toThrowError(NiceProError);
    expect(() => assertRemoteLibSqlUrl("http://127.0.0.1:8080")).not.toThrow();
    expect(() => assertRemoteLibSqlUrl("libsql://test-db.example.com")).not.toThrow();
  });
});

describe("@nicepro/config schema & semantic validation", () => {
  it("rejects unknown SQL provider and unknown fields with precise paths", () => {
    const res = validateConfigDocument({
      specVersion: "nicepro/v1alpha1",
      kind: "DeploymentProfiles",
      metadata: { id: "bad-profiles" },
      application: "demo",
      profiles: {
        p1: {
          runtime: "node",
          dataSource: {
            type: "sql",
            provider: "mysql",
            connection: { fileRef: "env:X" },
          },
          unknownExtra: true,
        },
      },
      activation: {
        profileIdRef: "env:ACTIVE",
        mode: "explicit",
        autoFailover: false,
        autoMigrate: false,
      },
    });

    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.path.includes("/profiles/p1/unknownExtra"))).toBe(true);
    expect(res.errors.some((e) => e.path.includes("/profiles/p1/dataSource"))).toBe(true);
  });

  it("rejects SQLite on Workers runtime and autoFailover=true", () => {
    const res = validateConfigDocument({
      specVersion: "nicepro/v1alpha1",
      kind: "DeploymentProfiles",
      metadata: { id: "bad-runtime" },
      application: "demo",
      profiles: {
        bad: {
          runtime: "workers",
          dataSource: {
            type: "sql",
            provider: "sqlite",
            connection: { fileRef: "env:SQLITE_FILE" },
          },
        },
      },
      activation: {
        profileIdRef: "env:ACTIVE",
        mode: "explicit",
        autoFailover: true,
        autoMigrate: false,
      },
    });

    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.code === "UNSUPPORTED_RUNTIME_PROVIDER")).toBe(true);
    expect(res.errors.some((e) => e.path === "/activation/autoFailover")).toBe(true);
  });

  it("rejects undeclared SQL parameters in QueryPack", () => {
    const res = validateConfigDocument({
      specVersion: "nicepro/v1alpha1",
      kind: "QueryPack",
      metadata: { id: "bad-queries" },
      dialectAssignment: {
        sqlite: "sqlite-family",
        libsql: "sqlite-family",
        d1: "sqlite-family",
        postgres: "postgres",
      },
      queries: {
        "record.get": {
          readOnly: true,
          parameters: { id: { type: "text", required: true } },
          dialects: {
            "sqlite-family": { sql: "SELECT * FROM records WHERE id = :id AND org = :undeclared" },
            postgres: { sql: "SELECT * FROM records WHERE id = :id" },
          },
        },
      },
    });

    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.code === "UNDECLARED_SQL_PARAM")).toBe(true);
  });

  it("audits all examples/**/*.plan.yaml drafts: valid in draft mode, explicitly blocked in runtime mode", () => {
    const report = auditPlanDrafts(repoRoot);
    expect(report.totalFiles).toBe(5);
    expect(report.allValidInDraftMode).toBe(true);
    expect(report.anyRuntimeReady).toBe(false);
    for (const file of report.files) {
      expect(file.runtimeBlockers.length).toBeGreaterThan(0);
      expect(file.placeholders.length).toBeGreaterThan(0);
    }
  });
});
