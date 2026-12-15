import { NiceProError } from "./errors.js";

export const CAPABILITY_STATES = ["supported", "unsupported", "unverified"] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export const CAPABILITY_NAMES = [
  "atomicBatch",
  "interactiveTransactions",
  "compareAndSwap",
  "jsonRead",
  "streamingRows",
  "blobValues",
  "fullTextSearch",
  "snapshotExport",
] as const;

export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

export type CapabilityMatrix = Readonly<Record<CapabilityName, CapabilityState>>;

/**
 * Minimum common SQL capabilities required across all four v1 SQL providers
 * (SQLite, PostgreSQL, remote libSQL, D1 Binding).
 */
export const MINIMUM_COMMON_SQL_CAPABILITIES: readonly CapabilityName[] = [
  "atomicBatch",
  "compareAndSwap",
  "jsonRead",
] as const;

export function createDefaultCapabilityMatrix(
  overrides: Partial<Record<CapabilityName, CapabilityState>> = {},
): CapabilityMatrix {
  return {
    atomicBatch: overrides.atomicBatch ?? "unverified",
    interactiveTransactions: overrides.interactiveTransactions ?? "unverified",
    compareAndSwap: overrides.compareAndSwap ?? "unverified",
    jsonRead: overrides.jsonRead ?? "unverified",
    streamingRows: overrides.streamingRows ?? "unverified",
    blobValues: overrides.blobValues ?? "unverified",
    fullTextSearch: overrides.fullTextSearch ?? "unverified",
    snapshotExport: overrides.snapshotExport ?? "unverified",
  };
}

/**
 * Verifies that every required capability is explicitly `supported`.
 * `unverified` is never treated as `supported`.
 */
export function assertCapabilitiesSupported(
  required: readonly CapabilityName[],
  actual: CapabilityMatrix,
  subject: string,
): void {
  const missing: Array<{ capability: CapabilityName; state: CapabilityState }> = [];
  for (const cap of required) {
    const state = actual[cap];
    if (state !== "supported") {
      missing.push({ capability: cap, state });
    }
  }
  if (missing.length > 0) {
    throw new NiceProError({
      code: "UNSUPPORTED_CAPABILITY",
      message: `${subject} does not support required capabilities: ${missing
        .map((m) => `${m.capability}=${m.state}`)
        .join(", ")}`,
      details: { subject, missing },
    });
  }
}
