import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  NiceProError,
  type ExecutionContext,
  type FileStorage,
  type SqlProvider,
} from "@nicepro/core";
import {
  compileInsert,
  decodeOutputValue,
  quoteIdent,
  type EntityDefinition,
  type SqlDialectFamily,
} from "@nicepro/query";

export const BUNDLE_VERSION = "1.0" as const;

export interface BundleFileEntry {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
}

export interface MigrationManifest {
  readonly bundleVersion: typeof BUNDLE_VERSION;
  readonly appId: string;
  readonly logicalSchemaVersion: number;
  readonly exportId: string;
  readonly exportedAt: string;
  readonly sourceProvider: string;
  readonly sourceTransport: string;
  readonly sourceDatasetId: string;
  readonly consistencyBoundary: "maintenance-readonly" | "snapshot";
  readonly webhookReplayPolicy: "paused";
  readonly entityOrder: readonly string[];
  readonly entityCounts: Readonly<Record<string, number>>;
  readonly files: readonly BundleFileEntry[];
  readonly canonicalDigest: string;
}

/**
 * Deterministic JSON serialization with recursively sorted object keys
 * so SQLite JSON text and PostgreSQL JSONB compare identically.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

function sha256(data: string | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function normalizeRowForBundle(
  entity: EntityDefinition,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of Object.values(entity.fields)) {
    if (field.name in raw) {
      out[field.name] = decodeOutputValue(field.type, raw[field.name]);
    }
  }
  if (entity.revisionColumn && entity.revisionColumn in raw) {
    out[entity.revisionColumn] = Number(raw[entity.revisionColumn]);
  }
  return out;
}

export async function exportMigrationBundle(options: {
  readonly provider: SqlProvider;
  readonly appId: string;
  readonly logicalSchemaVersion: number;
  readonly entities: Readonly<Record<string, EntityDefinition>>;
  readonly entityOrder: readonly string[];
  readonly bundleDir: string;
  readonly fileStorage?: FileStorage;
  readonly ctx: ExecutionContext;
}): Promise<MigrationManifest> {
  const { provider, appId, logicalSchemaVersion, entities, entityOrder, bundleDir, fileStorage, ctx } =
    options;
  const desc = await provider.describe();
  const exportId = crypto.randomUUID();

  fs.mkdirSync(path.join(bundleDir, "records"), { recursive: true });
  fs.mkdirSync(path.join(bundleDir, "files"), { recursive: true });

  const entityCounts: Record<string, number> = {};
  const digestParts: string[] = [];

  for (const entityName of entityOrder) {
    const entity = entities[entityName];
    if (!entity) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: `Unknown entity "${entityName}"` });
    }
    const pk = quoteIdent(entity.primaryKey);
    const table = quoteIdent(entity.table);
    const res = await provider.execute<Record<string, unknown>>(
      {
        sql: `SELECT * FROM ${table} ORDER BY ${pk} ASC`,
        params: [],
        operationId: `migration.export.${entityName}`,
        readOnly: true,
      },
      ctx,
    );

    const lines: string[] = [];
    for (const rawRow of res.rows) {
      const normalized = normalizeRowForBundle(entity, rawRow);
      const line = canonicalJsonStringify(normalized);
      lines.push(line);
      digestParts.push(`${entityName}:${line}`);
    }
    entityCounts[entityName] = lines.length;
    fs.writeFileSync(
      path.join(bundleDir, "records", `${entityName}.ndjson`),
      lines.join("\n") + (lines.length > 0 ? "\n" : ""),
      "utf8",
    );
  }

  const files: BundleFileEntry[] = [];
  if (fileStorage) {
    const listed = await fileStorage.list("", ctx);
    for (const meta of listed) {
      const got = await fileStorage.get(meta.key, ctx);
      if (!got) continue;
      const chunks: Uint8Array[] = [];
      const reader = got.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks);
      const actualHash = sha256(bytes);
      const safeRel = meta.key.replace(/\.\./g, "_");
      const outPath = path.join(bundleDir, "files", safeRel);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, bytes);
      files.push({
        key: meta.key,
        size: bytes.byteLength,
        sha256: actualHash,
        contentType: meta.contentType,
      });
      digestParts.push(`file:${meta.key}:${actualHash}`);
    }
  }

  const manifest: MigrationManifest = {
    bundleVersion: BUNDLE_VERSION,
    appId,
    logicalSchemaVersion,
    exportId,
    exportedAt: new Date().toISOString(),
    sourceProvider: desc.provider,
    sourceTransport: desc.transport,
    sourceDatasetId: desc.datasetId,
    consistencyBoundary: "maintenance-readonly",
    webhookReplayPolicy: "paused",
    entityOrder,
    entityCounts,
    files,
    canonicalDigest: sha256(digestParts.join("\n")),
  };

  fs.writeFileSync(path.join(bundleDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

export function verifyMigrationBundle(options: {
  readonly bundleDir: string;
  readonly expectedAppId?: string;
  readonly expectedSchemaVersion?: number;
}): { readonly ok: true; readonly manifest: MigrationManifest } {
  const manifestPath = path.join(options.bundleDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new NiceProError({ code: "VALIDATION_ERROR", message: "Missing manifest.json in bundle" });
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as MigrationManifest;
  if (manifest.bundleVersion !== BUNDLE_VERSION) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: `Unsupported bundleVersion "${String(manifest.bundleVersion)}"`,
    });
  }
  if (options.expectedAppId && manifest.appId !== options.expectedAppId) {
    throw new NiceProError({
      code: "CONFLICT",
      message: `Bundle appId "${manifest.appId}" does not match target "${options.expectedAppId}"`,
    });
  }
  if (
    options.expectedSchemaVersion !== undefined &&
    manifest.logicalSchemaVersion !== options.expectedSchemaVersion
  ) {
    throw new NiceProError({
      code: "CONFLICT",
      message: `Bundle logicalSchemaVersion ${manifest.logicalSchemaVersion} != ${options.expectedSchemaVersion}`,
    });
  }

  const digestParts: string[] = [];
  for (const entityName of manifest.entityOrder) {
    const ndjsonPath = path.join(options.bundleDir, "records", `${entityName}.ndjson`);
    if (!fs.existsSync(ndjsonPath)) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Missing entity segment "${entityName}.ndjson" in bundle`,
      });
    }
    const content = fs.readFileSync(ndjsonPath, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length !== manifest.entityCounts[entityName]) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Row count mismatch for "${entityName}": expected ${manifest.entityCounts[entityName]}, got ${lines.length}`,
      });
    }
    for (const line of lines) {
      digestParts.push(`${entityName}:${line}`);
    }
  }

  for (const f of manifest.files) {
    const filePath = path.join(options.bundleDir, "files", f.key);
    if (!fs.existsSync(filePath)) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Missing attachment file "${f.key}" in bundle`,
      });
    }
    const actualHash = sha256(fs.readFileSync(filePath));
    if (actualHash !== f.sha256) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Attachment "${f.key}" SHA-256 mismatch (corrupted bundle)`,
      });
    }
    digestParts.push(`file:${f.key}:${actualHash}`);
  }

  const actualDigest = sha256(digestParts.join("\n"));
  if (actualDigest !== manifest.canonicalDigest) {
    throw new NiceProError({
      code: "CONFLICT",
      message: "Bundle canonicalDigest verification failed (corrupted data)",
    });
  }

  return { ok: true, manifest };
}

export interface MigrationCheckpoint {
  readonly exportId: string;
  readonly appId: string;
  readonly targetDatasetId: string;
  readonly status: "in_progress" | "completed";
  readonly completedEntities: readonly string[];
  readonly currentEntity?: string;
  readonly currentEntityRowCount: number;
  readonly importedFiles: readonly string[];
  readonly updatedAt: string;
}

export interface MigrationPlanResult {
  readonly ok: boolean;
  readonly appId: string;
  readonly exportId: string;
  readonly sourceProvider: string;
  readonly sourceDatasetId: string;
  readonly targetProvider: string;
  readonly targetTransport: string;
  readonly targetDatasetId: string;
  readonly sameDatasetRestore: boolean;
  readonly entityCounts: Readonly<Record<string, number>>;
  readonly totalRows: number;
  readonly totalFiles: number;
  readonly webhookReplayPolicy: "paused";
  readonly canonicalDigest: string;
  readonly warnings: readonly string[];
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Preflight check before importing a migration bundle into a target provider.
 * Verifies bundle integrity, target reachability, and explicit dataset identity without mutating target.
 */
export async function planMigration(options: {
  readonly bundleDir: string;
  readonly targetProvider: SqlProvider;
  readonly expectedAppId?: string;
  readonly expectedSchemaVersion?: number;
  readonly confirmTargetDatasetId: string;
}): Promise<MigrationPlanResult> {
  const { manifest } = verifyMigrationBundle({
    bundleDir: options.bundleDir,
    ...(options.expectedAppId ? { expectedAppId: options.expectedAppId } : {}),
    ...(options.expectedSchemaVersion !== undefined
      ? { expectedSchemaVersion: options.expectedSchemaVersion }
      : {}),
  });

  const targetDesc = await options.targetProvider.describe();
  if (targetDesc.datasetId !== options.confirmTargetDatasetId) {
    throw new NiceProError({
      code: "CONFLICT",
      message: `Target dataset confirmation mismatch: expected "${targetDesc.datasetId}", got "${options.confirmTargetDatasetId}"`,
    });
  }

  const sameDatasetRestore =
    manifest.sourceProvider === targetDesc.provider &&
    manifest.sourceDatasetId === targetDesc.datasetId;

  const warnings: string[] = [];
  if (sameDatasetRestore) {
    warnings.push(
      `Same-database restore detected (${targetDesc.provider}/${targetDesc.datasetId}); ensure target tables are cleared or isolated before import.`,
    );
  }
  if (targetDesc.capabilities.atomicBatch !== "supported") {
    warnings.push(
      `Target transport "${targetDesc.transport}" does not declare atomicBatch=supported; import uses checkpointed row writes.`,
    );
  }

  const totalRows = Object.values(manifest.entityCounts).reduce((a, b) => a + b, 0);
  return {
    ok: true,
    appId: manifest.appId,
    exportId: manifest.exportId,
    sourceProvider: manifest.sourceProvider,
    sourceDatasetId: manifest.sourceDatasetId,
    targetProvider: targetDesc.provider,
    targetTransport: targetDesc.transport,
    targetDatasetId: targetDesc.datasetId,
    sameDatasetRestore,
    entityCounts: manifest.entityCounts,
    totalRows,
    totalFiles: manifest.files.length,
    webhookReplayPolicy: manifest.webhookReplayPolicy,
    canonicalDigest: manifest.canonicalDigest,
    warnings,
  };
}

export async function importMigrationBundle(options: {
  readonly targetProvider: SqlProvider;
  readonly targetDialect: SqlDialectFamily;
  readonly appId: string;
  readonly logicalSchemaVersion: number;
  readonly entities: Readonly<Record<string, EntityDefinition>>;
  readonly bundleDir: string;
  readonly targetFileStorage?: FileStorage;
  readonly ctx: ExecutionContext;
  readonly checkpointFile?: string;
  readonly resume?: boolean;
  readonly onRowImported?: (info: {
    readonly entity: string;
    readonly rowIndex: number;
    readonly totalEntityRows: number;
  }) => void | Promise<void>;
}): Promise<{
  readonly importedRows: number;
  readonly importedFiles: number;
  readonly resumedFromCheckpoint: boolean;
  readonly verifiedDigest: string;
}> {
  const {
    targetProvider,
    targetDialect,
    appId,
    logicalSchemaVersion,
    entities,
    bundleDir,
    targetFileStorage,
    ctx,
    checkpointFile,
    resume = false,
    onRowImported,
  } = options;

  const { manifest } = verifyMigrationBundle({
    bundleDir,
    expectedAppId: appId,
    expectedSchemaVersion: logicalSchemaVersion,
  });

  const targetDesc = await targetProvider.describe();

  // Load existing checkpoint if resuming
  let priorCheckpoint: MigrationCheckpoint | undefined;
  if (resume && checkpointFile && fs.existsSync(checkpointFile)) {
    const parsed = JSON.parse(fs.readFileSync(checkpointFile, "utf8")) as MigrationCheckpoint;
    if (parsed.exportId !== manifest.exportId) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Checkpoint exportId "${parsed.exportId}" does not match bundle "${manifest.exportId}"`,
      });
    }
    if (parsed.targetDatasetId !== targetDesc.datasetId) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Checkpoint targetDatasetId "${parsed.targetDatasetId}" does not match target "${targetDesc.datasetId}"`,
      });
    }
    priorCheckpoint = parsed;
  }

  // Track import exportId idempotently to prevent blind duplicate overwrite
  const p = (i: number) => (targetDialect === "postgres" ? `$${i}` : "?");
  await targetProvider.execute(
    {
      sql: `CREATE TABLE IF NOT EXISTS np_migration_imports (export_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, imported_at TEXT NOT NULL)`,
      params: [],
      operationId: "migration.import.init",
      readOnly: false,
    },
    ctx,
  );
  const already = await targetProvider.execute(
    {
      sql: `SELECT export_id FROM np_migration_imports WHERE export_id = ${p(1)}`,
      params: [{ type: "id", value: manifest.exportId }],
      operationId: "migration.import.check",
      readOnly: true,
    },
    ctx,
  );
  if (already.rows.length > 0) {
    throw new NiceProError({
      code: "CONFLICT",
      message: `Migration bundle exportId "${manifest.exportId}" was already imported into target`,
    });
  }

  const completedEntities = new Set<string>(priorCheckpoint?.completedEntities ?? []);
  const importedFileKeys = new Set<string>(priorCheckpoint?.importedFiles ?? []);
  let importedRows = 0;

  const saveCheckpoint = (state: {
    status: "in_progress" | "completed";
    currentEntity?: string;
    currentEntityRowCount: number;
  }) => {
    if (!checkpointFile) return;
    const cp: MigrationCheckpoint = {
      exportId: manifest.exportId,
      appId,
      targetDatasetId: targetDesc.datasetId,
      status: state.status,
      completedEntities: [...completedEntities],
      ...(state.currentEntity ? { currentEntity: state.currentEntity } : {}),
      currentEntityRowCount: state.currentEntityRowCount,
      importedFiles: [...importedFileKeys],
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(checkpointFile, cp);
  };

  for (const entityName of manifest.entityOrder) {
    const entity = entities[entityName];
    if (!entity) {
      throw new NiceProError({ code: "VALIDATION_ERROR", message: `Target missing entity "${entityName}"` });
    }
    if (completedEntities.has(entityName)) {
      continue;
    }
    const ndjsonPath = path.join(bundleDir, "records", `${entityName}.ndjson`);
    const lines = fs
      .readFileSync(ndjsonPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    const startIdx =
      priorCheckpoint && priorCheckpoint.currentEntity === entityName
        ? priorCheckpoint.currentEntityRowCount
        : 0;

    for (let idx = startIdx; idx < lines.length; idx++) {
      const record = JSON.parse(lines[idx]!) as Record<string, unknown>;
      const stmt = compileInsert({
        entity,
        dialect: targetDialect,
        operationId: `migration.import.${entityName}`,
        record,
      });
      await targetProvider.execute(stmt, ctx);
      if (entity.revisionColumn && typeof record[entity.revisionColumn] === "number" && record[entity.revisionColumn] !== 1) {
        const revCol = quoteIdent(entity.revisionColumn);
        const pkCol = quoteIdent(entity.primaryKey);
        await targetProvider.execute(
          {
            sql: `UPDATE ${quoteIdent(entity.table)} SET ${revCol} = ${p(1)} WHERE ${pkCol} = ${p(2)}`,
            params: [
              { type: "int32", value: record[entity.revisionColumn] },
              { type: "id", value: record[entity.primaryKey] },
            ],
            operationId: `migration.import.rev.${entityName}`,
            readOnly: false,
          },
          ctx,
        );
      }
      importedRows++;
      saveCheckpoint({
        status: "in_progress",
        currentEntity: entityName,
        currentEntityRowCount: idx + 1,
      });
      if (onRowImported) {
        await onRowImported({ entity: entityName, rowIndex: idx, totalEntityRows: lines.length });
      }
    }

    completedEntities.add(entityName);
    saveCheckpoint({
      status: "in_progress",
      currentEntityRowCount: 0,
    });
  }

  let importedFiles = 0;
  if (targetFileStorage) {
    for (const f of manifest.files) {
      if (importedFileKeys.has(f.key)) {
        const existing = await targetFileStorage.head(f.key, ctx);
        if (existing && existing.sha256 === f.sha256) {
          continue;
        }
      }
      const bytes = fs.readFileSync(path.join(bundleDir, "files", f.key));
      const stored = await targetFileStorage.put(
        f.key,
        new Uint8Array(bytes),
        { contentType: f.contentType },
        ctx,
      );
      if (stored.sha256 !== f.sha256) {
        throw new NiceProError({
          code: "CONFLICT",
          message: `Post-import attachment hash mismatch for "${f.key}"`,
        });
      }
      importedFileKeys.add(f.key);
      importedFiles++;
      saveCheckpoint({
        status: "in_progress",
        currentEntityRowCount: 0,
      });
    }
  }

  // Record exportId
  await targetProvider.execute(
    {
      sql: `INSERT INTO np_migration_imports (export_id, app_id, imported_at) VALUES (${p(1)}, ${p(2)}, ${p(3)})`,
      params: [
        { type: "id", value: manifest.exportId },
        { type: "text", value: appId },
        { type: "instant", value: new Date().toISOString() },
      ],
      operationId: "migration.import.record",
      readOnly: false,
    },
    ctx,
  );

  // Post-import verification: compute target canonical digest and prove exact match
  const verifyDir = fs.mkdtempSync(path.join(path.dirname(bundleDir), "np-verify-"));
  try {
    const reExport = await exportMigrationBundle({
      provider: targetProvider,
      appId,
      logicalSchemaVersion,
      entities,
      entityOrder: manifest.entityOrder,
      bundleDir: verifyDir,
      ...(targetFileStorage ? { fileStorage: targetFileStorage } : {}),
      ctx,
    });
    if (reExport.canonicalDigest !== manifest.canonicalDigest) {
      throw new NiceProError({
        code: "CONFLICT",
        message: "Post-import canonical digest mismatch between source bundle and target database",
      });
    }
    saveCheckpoint({ status: "completed", currentEntityRowCount: 0 });
    return {
      importedRows,
      importedFiles,
      resumedFromCheckpoint: Boolean(priorCheckpoint),
      verifiedDigest: reExport.canonicalDigest,
    };
  } finally {
    fs.rmSync(verifyDir, { recursive: true, force: true });
  }
}
