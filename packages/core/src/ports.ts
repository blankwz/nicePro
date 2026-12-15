import type { ExecutionContext, Principal } from "./types.js";

export interface StoredObjectMeta {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly createdAt: string;
}

export interface FileStorage {
  put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options: { readonly contentType: string; readonly maxBytes?: number },
    ctx: ExecutionContext,
  ): Promise<StoredObjectMeta>;
  get(key: string, ctx: ExecutionContext): Promise<{
    readonly meta: StoredObjectMeta;
    readonly body: ReadableStream<Uint8Array>;
  } | null>;
  head(key: string, ctx: ExecutionContext): Promise<StoredObjectMeta | null>;
  delete(key: string, ctx: ExecutionContext): Promise<boolean>;
  list(prefix: string, ctx: ExecutionContext): Promise<readonly StoredObjectMeta[]>;
}

export interface OutboxEvent {
  readonly eventId: string;
  readonly appId: string;
  readonly topic: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface EventStore {
  claimBatch(
    workerId: string,
    limit: number,
    leaseMs: number,
    ctx: ExecutionContext,
  ): Promise<readonly OutboxEvent[]>;
  ack(eventId: string, workerId: string, ctx: ExecutionContext): Promise<void>;
  fail(eventId: string, workerId: string, reason: string, ctx: ExecutionContext): Promise<void>;
}

export interface Scheduler {
  register(jobId: string, intervalMs: number, handler: () => Promise<void>): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface AuthVerifier {
  verify(request: Request): Promise<Principal | null>;
}

export interface TelemetryEvent {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly message: string;
  readonly requestId?: string;
  readonly operationId?: string;
  readonly appId?: string;
  readonly profileRevision?: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

export interface Telemetry {
  log(event: TelemetryEvent): void;
}
