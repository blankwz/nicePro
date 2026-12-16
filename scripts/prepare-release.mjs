import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const packagesDir = path.join(repoRoot, "packages");

const results = [];
for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const pkgPath = path.join(packagesDir, entry.name, "package.json");
  if (!fs.existsSync(pkgPath)) continue;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const missing = [];
  if (!pkg.license) missing.push("license");
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) missing.push("files");
  if (!pkg.exports) missing.push("exports");
  if (!pkg.publishConfig) missing.push("publishConfig");
  results.push({
    name: pkg.name,
    version: pkg.version,
    ok: missing.length === 0,
    missing,
  });
}

const ok = results.every((r) => r.ok);
console.log(
  JSON.stringify(
    {
      dryRunOnly: true,
      note: "This script verifies package publish metadata only and NEVER publishes to any registry.",
      ok,
      packages: results,
    },
    null,
    2,
  ),
);
if (!ok) process.exitCode = 1;
