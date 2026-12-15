import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const outFile = path.join(pkgRoot, "dist", "worker-probe.bundle.mjs");

const FORBIDDEN_PATTERNS = [
  "better-sqlite3",
  "node:fs",
  "node:sqlite",
  "node:child_process",
  "node:net",
  "node:tls",
  "pg-native",
  'from "fs"',
  "from 'fs'",
  'require("fs")',
  "require('fs')",
];

async function main() {
  const result = await build({
    entryPoints: [path.join(pkgRoot, "src", "index.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser", "import"],
    outfile: outFile,
    metafile: true,
  });

  const bundleText = fs.readFileSync(outFile, "utf8");
  const violations = FORBIDDEN_PATTERNS.filter((pat) => bundleText.includes(pat));
  const inputs = Object.keys(result.metafile?.inputs ?? {});

  const report = {
    ok: violations.length === 0,
    bundleBytes: Buffer.byteLength(bundleText, "utf8"),
    inputFiles: inputs,
    forbiddenPatternsChecked: FORBIDDEN_PATTERNS,
    violations,
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
