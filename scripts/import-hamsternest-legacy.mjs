import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const requireFromSqlitePkg = createRequire(new URL("../packages/provider-sqlite/package.json", import.meta.url));
const Database = requireFromSqlitePkg("better-sqlite3");
import { SqliteProvider } from "../packages/provider-sqlite/dist/index.js";
import {
  BUNDLE_VERSION,
  canonicalJsonStringify,
  importMigrationBundle,
  verifyMigrationBundle,
} from "../packages/migration/dist/index.js";
import {
  HAMSTERNEST_ENTITIES,
  initializeHamsterNestSchema,
} from "../applications/hamsternest/dist/index.js";

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function asString(v, fallback = "") {
  return typeof v === "string" ? v : v === null || v === undefined ? fallback : String(v);
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

function asObject(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function asBool(v) {
  return v === true || v === 1 || v === "1" || v === "true";
}

function asNullableString(v) {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function normalizeLegacyRow(entityName, id, doc) {
  const now = new Date().toISOString();
  const baseMeta = asObject(doc.meta);
  const createdAt = asString(doc.created_at, now);
  const updatedAt = asString(doc.updated_at, createdAt);
  const deletedAt = asNullableString(doc.deleted_at);

  if (entityName === "items") {
    const known = new Set([
      "id", "type", "title", "content", "content_hash", "tags", "note", "meta",
      "starred", "use_count", "source", "source_url", "source_person",
      "published_at", "created_at", "updated_at", "deleted_at", "np_revision",
    ]);
    const extra = {};
    for (const [k, v] of Object.entries(doc)) {
      if (!known.has(k) && v !== undefined) extra[k] = v;
    }
    const meta = Object.keys(extra).length > 0 ? { ...baseMeta, _legacy: extra } : baseMeta;
    return {
      id,
      type: asString(doc.type, "link"),
      title: asString(doc.title, ""),
      content: asString(doc.content, ""),
      content_hash: asString(doc.content_hash, ""),
      tags: asArray(doc.tags),
      note: asString(doc.note, ""),
      meta,
      starred: asBool(doc.starred),
      use_count: Number.isFinite(Number(doc.use_count)) ? Math.trunc(Number(doc.use_count)) : 0,
      source: asString(doc.source, "web"),
      source_url: asString(doc.source_url, ""),
      source_person: asString(doc.source_person, ""),
      published_at: asString(doc.published_at, ""),
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: deletedAt,
      np_revision: Number.isFinite(Number(doc.np_revision)) && Number(doc.np_revision) >= 1 ? Math.trunc(Number(doc.np_revision)) : 1,
    };
  }

  if (entityName === "inbox") {
    return {
      id,
      type: asString(doc.type, "note"),
      title: asString(doc.title, ""),
      content: asString(doc.content, ""),
      tags: asArray(doc.tags),
      note: asString(doc.note, ""),
      meta: baseMeta,
      source: asString(doc.source, "web"),
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: deletedAt,
      np_revision: 1,
    };
  }

  if (entityName === "tasks") {
    return {
      id,
      title: asString(doc.title, ""),
      content: asString(doc.content, ""),
      status: asString(doc.status, "todo"),
      tags: asArray(doc.tags),
      meta: baseMeta,
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: deletedAt,
      np_revision: 1,
    };
  }

  if (entityName === "annotations") {
    return {
      id,
      item_id: asString(doc.item_id, ""),
      quote: asString(doc.quote, ""),
      note: asString(doc.note, ""),
      anchor: asObject(doc.anchor),
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: deletedAt,
      np_revision: 1,
    };
  }

  if (entityName === "clipboard") {
    return {
      id,
      title: asString(doc.title, ""),
      content: asString(doc.content, ""),
      content_type: asString(doc.content_type, "text/plain"),
      tags: asArray(doc.tags),
      meta: baseMeta,
      source: asString(doc.source, "web"),
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: deletedAt,
      np_revision: 1,
    };
  }

  throw new Error(`Unsupported legacy entity: ${entityName}`);
}

/**
 * Strictly read-only exporter from a legacy HamsterNest SQLite DB (`id, data` JSON rows)
 * into a standard nicePro versioned migration bundle. Never writes to the source DB.
 */
export function exportLegacyHamsterDbToBundle(options) {
  const { sourceDbPath, bundleDir } = options;
  const entityOrder = ["items", "inbox", "tasks", "annotations", "clipboard"];

  // Open source DB strictly READ-ONLY so mutation is impossible
  const db = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
  try {
    const existingTables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );

    fs.mkdirSync(path.join(bundleDir, "records"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "files"), { recursive: true });

    const entityCounts = {};
    const digestParts = [];
    const itemIds = new Set();
    let skippedOrphanAnnotations = 0;

    for (const entityName of entityOrder) {
      const lines = [];
      if (existingTables.has(entityName)) {
        const rows = db.prepare(`SELECT id, data FROM "${entityName}" ORDER BY id ASC`).all();
        for (const row of rows) {
          const doc = typeof row.data === "string" ? JSON.parse(row.data) : {};
          const normalized = normalizeLegacyRow(entityName, String(row.id), doc);
          if (entityName === "items") {
            itemIds.add(normalized.id);
          }
          if (entityName === "annotations" && (!normalized.item_id || !itemIds.has(normalized.item_id))) {
            skippedOrphanAnnotations++;
            continue;
          }
          const line = canonicalJsonStringify(normalized);
          lines.push(line);
          digestParts.push(`${entityName}:${line}`);
        }
      }
      entityCounts[entityName] = lines.length;
      fs.writeFileSync(
        path.join(bundleDir, "records", `${entityName}.ndjson`),
        lines.join("\n") + (lines.length > 0 ? "\n" : ""),
        "utf8",
      );
    }

    const manifest = {
      bundleVersion: BUNDLE_VERSION,
      appId: "hamsternest",
      logicalSchemaVersion: 1,
      exportId: crypto.randomUUID(),
      exportedAt: new Date().toISOString(),
      sourceProvider: "legacy-hamsternest-sqlite",
      sourceTransport: "readonly-file",
      sourceDatasetId: path.basename(sourceDbPath),
      consistencyBoundary: "snapshot",
      webhookReplayPolicy: "paused",
      entityOrder,
      entityCounts,
      files: [],
      canonicalDigest: sha256(digestParts.join("\n")),
    };

    fs.writeFileSync(path.join(bundleDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    verifyMigrationBundle({ bundleDir, expectedAppId: "hamsternest", expectedSchemaVersion: 1 });
    return { manifest, skippedOrphanAnnotations };
  } finally {
    db.close();
  }
}

export async function rehearseLegacyImport(options) {
  const { sourceDbPath, bundleDir, targetDbPath } = options;
  const { manifest, skippedOrphanAnnotations } = exportLegacyHamsterDbToBundle({ sourceDbPath, bundleDir });

  fs.mkdirSync(path.dirname(targetDbPath), { recursive: true });
  if (fs.existsSync(targetDbPath)) {
    fs.rmSync(targetDbPath, { force: true });
  }
  const provider = new SqliteProvider({
    filePath: targetDbPath,
    backendId: "sqlite-hamsternest-rehearsal",
    datasetId: "hamsternest-rehearsal-sqlite",
  });
  try {
    await initializeHamsterNestSchema(provider, "sqlite-family");
    const imported = await importMigrationBundle({
      targetProvider: provider,
      targetDialect: "sqlite-family",
      appId: "hamsternest",
      logicalSchemaVersion: 1,
      entities: HAMSTERNEST_ENTITIES,
      bundleDir,
      ctx: {
        appId: "hamsternest",
        profileId: "rehearsal",
        profileRevision: "rev-1",
        requestId: crypto.randomUUID(),
        principal: { id: "rehearsal-cli", scopes: ["read", "write", "admin"] },
        signal: new AbortController().signal,
      },
    });
    return { manifest, imported, skippedOrphanAnnotations };
  } finally {
    await provider.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
  };
  const sourceDbPath = getArg("--source");
  const bundleDir = path.resolve(getArg("--bundle") || "./tmp/hamsternest-rehearsal-bundle");
  const targetDbPath = path.resolve(getArg("--target-db") || "./tmp/hamsternest-rehearsal/hamsternest.sqlite");
  if (!sourceDbPath) {
    console.error("Usage: node scripts/import-hamsternest-legacy.mjs --source <legacy/hamster.db> [--bundle <dir>] [--target-db <sqlite>]");
    process.exit(1);
  }
  const result = await rehearseLegacyImport({ sourceDbPath, bundleDir, targetDbPath });
  // Output ONLY aggregate counts & digest (never print personal record contents)
  console.log(
    JSON.stringify(
      {
        ok: true,
        exportId: result.manifest.exportId,
        entityCounts: result.manifest.entityCounts,
        importedRows: result.imported.importedRows,
        skippedOrphanAnnotations: result.skippedOrphanAnnotations,
        digestVerified: result.imported.verifiedDigest === result.manifest.canonicalDigest,
        canonicalDigest: result.manifest.canonicalDigest,
        targetDbPath,
      },
      null,
      2,
    ),
  );
}
