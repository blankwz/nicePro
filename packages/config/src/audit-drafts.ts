import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYamlConfig, validateConfigDocument, type ConfigDiagnostic } from "./validator.js";

export interface DraftAuditEntry {
  readonly file: string;
  readonly kind?: string;
  readonly schemaValidInDraftMode: boolean;
  readonly runtimeReady: boolean;
  readonly runtimeBlockers: readonly ConfigDiagnostic[];
  readonly draftWarnings: readonly ConfigDiagnostic[];
  readonly placeholders: readonly string[];
}

export interface DraftAuditReport {
  readonly auditedAt: string;
  readonly totalFiles: number;
  readonly allValidInDraftMode: boolean;
  readonly anyRuntimeReady: boolean;
  readonly files: readonly DraftAuditEntry[];
}

function collectPlaceholders(doc: Record<string, unknown>): string[] {
  const items: string[] = [];
  const meta = doc.metadata as Record<string, unknown> | undefined;
  if (meta?.stage === "design-only") {
    items.push("metadata.stage = design-only");
  }
  if (doc.kind === "ApplicationDefinition") {
    const entities = (doc.entities as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [name, ent] of Object.entries(entities)) {
      if (typeof ent.schemaFrom === "string") {
        items.push(`entities.${name}.schemaFrom = ${ent.schemaFrom} (unexpanded model)`);
      }
      if (!ent.fields && !ent.schemaFrom) {
        items.push(`entities.${name} has no explicit fields defined`);
      }
    }
    const plugins = Array.isArray(doc.plugins) ? (doc.plugins as string[]) : [];
    for (const p of plugins) {
      items.push(`plugin ${p} (unimplemented in P0)`);
    }
    const routes = Array.isArray(doc.routes) ? (doc.routes as Array<Record<string, unknown>>) : [];
    for (const r of routes) {
      if (r.status === "planned-extension") {
        items.push(`route ${String(r.method)} ${String(r.path)} (status=planned-extension)`);
      }
    }
  }
  if (doc.kind === "ConnectorDefinition") {
    const caps = (doc.capabilities as Record<string, string> | undefined) ?? {};
    for (const [cap, state] of Object.entries(caps)) {
      if (state === "unverified") {
        items.push(`capabilities.${cap} = unverified`);
      }
    }
  }
  if (doc.kind === "QueryPack") {
    const queries = (doc.queries as Record<string, unknown> | undefined) ?? {};
    items.push(`queries contains ${Object.keys(queries).length} sample queries (incomplete set for P6)`);
  }
  return items;
}

export function auditPlanDrafts(repoRoot: string): DraftAuditReport {
  const targetFiles = [
    "examples/hamsternest/application.plan.yaml",
    "examples/hamsternest/profiles.plan.yaml",
    "examples/hamsternest/http-connector.plan.yaml",
    "examples/hamsternest/queries.plan.yaml",
    "examples/inventory/application.plan.yaml",
  ];

  const entries: DraftAuditEntry[] = [];
  for (const rel of targetFiles) {
    const abs = path.join(repoRoot, rel);
    const content = fs.readFileSync(abs, "utf8");
    const parsed = parseYamlConfig(content) as Record<string, unknown>;
    const draftRes = validateConfigDocument(parsed, { mode: "draft" });
    const runtimeRes = validateConfigDocument(parsed, { mode: "runtime" });

    entries.push({
      file: rel,
      ...(draftRes.kind !== undefined ? { kind: draftRes.kind } : {}),
      schemaValidInDraftMode: draftRes.valid,
      runtimeReady: runtimeRes.valid,
      runtimeBlockers: runtimeRes.errors,
      draftWarnings: draftRes.warnings,
      placeholders: collectPlaceholders(parsed),
    });
  }

  return {
    auditedAt: new Date().toISOString(),
    totalFiles: entries.length,
    allValidInDraftMode: entries.every((e) => e.schemaValidInDraftMode),
    anyRuntimeReady: entries.some((e) => e.runtimeReady),
    files: entries,
  };
}

// CLI entrypoint when run directly
const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(thisFile)) {
  const repoRoot = path.resolve(path.dirname(thisFile), "../../..");
  const report = auditPlanDrafts(repoRoot);
  console.log(JSON.stringify(report, null, 2));
  if (!report.allValidInDraftMode) {
    process.exitCode = 1;
  }
}
