import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgRoot, "../..");

const FORBIDDEN_PATTERNS = [
  "better-sqlite3",
  "node:fs",
  "node:sqlite",
  "node:child_process",
  "node:net",
  "node:tls",
  "pg-native",
  "provider-factory",
  'from "fs"',
  "from 'fs'",
  'require("fs")',
  "require('fs')",
];

async function probeEntry(name, entryPoint, outFile) {
  const result = await build({
    entryPoints: [entryPoint],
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

  return {
    name,
    ok: violations.length === 0,
    bundleBytes: Buffer.byteLength(bundleText, "utf8"),
    inputCount: inputs.length,
    violations,
  };
}

async function main() {
  const probes = [];
  probes.push(
    await probeEntry(
      "runtime-workers",
      path.join(pkgRoot, "src", "index.ts"),
      path.join(pkgRoot, "dist", "worker-probe.bundle.mjs"),
    ),
  );

  const workersTemplateEntry = path.join(repoRoot, "deploy", "workers", "src", "index.ts");
  if (fs.existsSync(workersTemplateEntry)) {
    probes.push(
      await probeEntry(
        "deploy-workers-template",
        workersTemplateEntry,
        path.join(pkgRoot, "dist", "deploy-workers-template.bundle.mjs"),
      ),
    );
  }

  const workersHamsterEntry = path.join(
    repoRoot,
    "deploy",
    "workers-hamsternest",
    "src",
    "index.ts",
  );
  if (fs.existsSync(workersHamsterEntry)) {
    probes.push(
      await probeEntry(
        "deploy-workers-hamsternest",
        workersHamsterEntry,
        path.join(pkgRoot, "dist", "deploy-workers-hamsternest.bundle.mjs"),
      ),
    );
  }

  const clientEntry = path.join(repoRoot, "packages", "client", "src", "index.ts");
  if (fs.existsSync(clientEntry)) {
    probes.push(
      await probeEntry(
        "client-pure-web",
        clientEntry,
        path.join(pkgRoot, "dist", "client-probe.bundle.mjs"),
      ),
    );
  }

  const allOk = probes.every((p) => p.ok);
  const report = {
    ok: allOk,
    forbiddenPatternsChecked: FORBIDDEN_PATTERNS,
    probes,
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
