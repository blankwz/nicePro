import { defineConfig } from "vitest/config";

// Real shared backends (Docker PG / remote sqld) are single databases reused by several
// test files (p6/p7/p8 create and DROP the same application tables). Running those files
// in parallel races on DDL (e.g. `relation "items" does not exist`). When any shared real
// backend is configured, run test files sequentially; pure local runs stay parallel.
const sharedRealBackend = Boolean(process.env.NICEPRO_PG_DSN || process.env.NICEPRO_LIBSQL_URL);

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts", "tests/**/*.test.ts"],
    globals: false,
    fileParallelism: !sharedRealBackend,
  },
});
