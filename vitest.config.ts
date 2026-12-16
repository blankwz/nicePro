import { defineConfig } from "vitest/config";

// Real shared backends (Docker PG / remote sqld) and multiple Miniflare workerd + FastAPI
// subprocess suites contend on shared DBs and Windows CPU/temp handles when run in parallel.
// Sequential file execution keeps `pnpm test` deterministic and race-free.
export default defineConfig({
  test: {
    environment: "node",
    include: [
      "packages/*/test/**/*.test.ts",
      "applications/*/test/**/*.test.ts",
      "tests/**/*.test.ts",
    ],
    globals: false,
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
