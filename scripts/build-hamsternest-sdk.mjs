import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "dist", "sdk");
fs.mkdirSync(outDir, { recursive: true });

const FORBIDDEN = [
  "better-sqlite3",
  "node:fs",
  "node:sqlite",
  "node:child_process",
  "node:net",
  "node:tls",
  "pg-native",
  "provider-factory",
];

const outMjs = path.join(outDir, "nicepro-hamsternest-sdk.mjs");
const outDts = path.join(outDir, "nicepro-hamsternest-sdk.d.mts");

await build({
  entryPoints: [path.join(repoRoot, "scripts", "hamsternest-sdk-entry.ts")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser", "import"],
  outfile: outMjs,
  banner: {
    js: "// @nicepro/hamsternest-sdk (self-contained pure-Web/Workers bundle; zero external runtime dependencies)\n",
  },
});

const bundleText = fs.readFileSync(outMjs, "utf8");
const violations = FORBIDDEN.filter((pat) => bundleText.includes(pat));
if (violations.length > 0) {
  console.error("SDK bundle contains forbidden Node patterns:", violations);
  process.exit(1);
}

const dts = `// Type declarations for self-contained @nicepro/hamsternest-sdk bundle

export interface Principal {
  readonly id: string;
  readonly scopes: readonly string[];
}

export interface AuthVerifier {
  verify(request: Request): Promise<Principal | null>;
}

export interface D1DatabaseLike {
  prepare(sql: string): unknown;
  batch?(statements: readonly unknown[]): Promise<unknown>;
}

export interface R2BucketLike {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown, options?: unknown): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  head?(key: string): Promise<unknown>;
  list?(options?: unknown): Promise<unknown>;
}

export interface CreateHamsterNestDataAppOptions {
  readonly db: D1DatabaseLike;
  readonly files?: R2BucketLike;
  readonly adminToken?: string;
  readonly datasetId?: string;
  readonly profileId?: string;
  readonly profileRevision?: string;
  readonly autoInitSchema?: boolean;
  readonly verifyRequest?: (req: Request) => Promise<Principal | null>;
}

export interface HamsterNestDataAppHandle {
  readonly app: { fetch(request: Request): Response | Promise<Response> };
  readonly kernel: unknown;
  readonly provider: unknown;
  fetch(request: Request): Response | Promise<Response>;
}

export declare function createHamsterNestDataApp(
  options: CreateHamsterNestDataAppOptions,
): Promise<HamsterNestDataAppHandle>;

export declare function initializeHamsterNestSchema(
  provider: unknown,
  dialect: "sqlite-family" | "postgres",
): Promise<void>;

export declare function verifyStoredApiToken(
  provider: unknown,
  dialect: "sqlite-family" | "postgres",
  token: string,
): Promise<Principal | null>;

export declare const HAMSTERNEST_ROUTES: readonly {
  readonly method: string;
  readonly path: string;
  readonly operation: string;
  readonly public?: boolean;
}[];
`;

fs.writeFileSync(outDts, dts, "utf8");

console.log(
  JSON.stringify(
    {
      ok: true,
      outMjs,
      outDts,
      bundleBytes: Buffer.byteLength(bundleText, "utf8"),
      violations,
    },
    null,
    2,
  ),
);
