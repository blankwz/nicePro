import {
  NiceProError,
  type BoundStatement,
  type EventStore,
  type ExecutionContext,
  type OutboxEvent,
  type SqlProvider,
} from "@nicepro/core";
import type { SqlDialectFamily } from "./types.js";

export const FRAMEWORK_INFRA_DDL: Readonly<Record<SqlDialectFamily, readonly string[]>> = {
  "sqlite-family": [
    `CREATE TABLE IF NOT EXISTS np_outbox_events (
      event_id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      leased_by TEXT,
      lease_until TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS np_event_dedup (
      event_id TEXT NOT NULL,
      consumer_id TEXT NOT NULL,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (event_id, consumer_id)
    )`,
    `CREATE TABLE IF NOT EXISTS np_schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
  ],
  postgres: [
    `CREATE TABLE IF NOT EXISTS np_outbox_events (
      event_id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      payload JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      leased_by TEXT,
      lease_until TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS np_event_dedup (
      event_id TEXT NOT NULL,
      consumer_id TEXT NOT NULL,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (event_id, consumer_id)
    )`,
    `CREATE TABLE IF NOT EXISTS np_schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`,
  ],
};

export interface SchemaMigration {
  readonly version: string;
  readonly checksum: string;
  readonly statements: Readonly<Record<SqlDialectFamily, readonly string[]>>;
}

export async function applySchemaMigrations(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
  migrations: readonly SchemaMigration[],
  ctx: ExecutionContext,
): Promise<{ readonly applied: string[]; readonly skipped: string[] }> {
  for (const ddl of FRAMEWORK_INFRA_DDL[dialect]) {
    await provider.execute({ sql: ddl, params: [], operationId: "infra.init", readOnly: false }, ctx);
  }
  const p = (i: number) => (dialect === "postgres" ? `$${i}` : "?");
  const existing = await provider.execute<{ version: string; checksum: string }>(
    { sql: "SELECT version, checksum FROM np_schema_migrations", params: [], operationId: "migration.list", readOnly: true },
    ctx,
  );
  const byVersion = new Map(existing.rows.map((r) => [r.version, r.checksum]));
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const mig of migrations) {
    const prev = byVersion.get(mig.version);
    if (prev !== undefined) {
      if (prev !== mig.checksum) {
        throw new NiceProError({
          code: "CONFLICT",
          message: `Migration "${mig.version}" checksum mismatch (expected ${prev}, got ${mig.checksum})`,
        });
      }
      skipped.push(mig.version);
      continue;
    }
    for (const sql of mig.statements[dialect]) {
      await provider.execute({ sql, params: [], operationId: `migration.${mig.version}`, readOnly: false }, ctx);
    }
    await provider.execute(
      {
        sql: `INSERT INTO np_schema_migrations (version, checksum, applied_at) VALUES (${p(1)}, ${p(2)}, ${p(3)})`,
        params: [
          { type: "text", value: mig.version },
          { type: "text", value: mig.checksum },
          { type: "instant", value: new Date().toISOString() },
        ],
        operationId: `migration.record.${mig.version}`,
        readOnly: false,
      },
      ctx,
    );
    applied.push(mig.version);
  }
  return { applied, skipped };
}

export class SqlOutboxEventStore implements EventStore {
  constructor(
    private readonly provider: SqlProvider,
    private readonly dialect: SqlDialectFamily,
    private readonly maxAttempts = 3,
  ) {}

  private p(i: number): string {
    return this.dialect === "postgres" ? `$${i}` : "?";
  }

  public async init(ctx: ExecutionContext): Promise<void> {
    for (const ddl of FRAMEWORK_INFRA_DDL[this.dialect]) {
      await this.provider.execute({ sql: ddl, params: [], operationId: "outbox.init", readOnly: false }, ctx);
    }
  }

  /**
   * Builds a BoundStatement for enqueuing an outbox event INSIDE the same atomicBatch as the business write.
   */
  public buildEnqueueStatement(event: OutboxEvent): BoundStatement {
    const now = new Date().toISOString();
    const payloadExpr = this.dialect === "postgres" ? `CAST(${this.p(4)} AS jsonb)` : this.p(4);
    return {
      sql: `INSERT INTO np_outbox_events (event_id, app_id, topic, payload, status, attempts, max_attempts, created_at, updated_at) VALUES (${this.p(1)}, ${this.p(2)}, ${this.p(3)}, ${payloadExpr}, 'pending', 0, ${this.p(5)}, ${this.p(6)}, ${this.p(7)})`,
      params: [
        { type: "id", value: event.eventId },
        { type: "text", value: event.appId },
        { type: "text", value: event.topic },
        { type: "json", value: event.payload },
        { type: "int32", value: this.maxAttempts },
        { type: "instant", value: event.createdAt },
        { type: "instant", value: now },
      ],
      operationId: "outbox.enqueue",
      readOnly: false,
    };
  }

  public async claimBatch(
    workerId: string,
    limit: number,
    leaseMs: number,
    ctx: ExecutionContext,
  ): Promise<readonly OutboxEvent[]> {
    const now = new Date().toISOString();
    const leaseUntil = new Date(Date.now() + leaseMs).toISOString();

    const candidates = await this.provider.execute<{
      event_id: string;
      app_id: string;
      topic: string;
      payload: unknown;
      created_at: string;
    }>(
      {
        sql: `SELECT event_id, app_id, topic, payload, created_at FROM np_outbox_events WHERE app_id = ${this.p(1)} AND (status = 'pending' OR (status = 'leased' AND lease_until <= ${this.p(2)})) ORDER BY created_at ASC LIMIT ${this.p(3)}`,
        params: [
          { type: "text", value: ctx.appId },
          { type: "instant", value: now },
          { type: "int32", value: limit },
        ],
        operationId: "outbox.candidates",
        readOnly: true,
      },
      ctx,
    );

    const claimed: OutboxEvent[] = [];
    for (const row of candidates.rows) {
      // Conditional CAS lease claim: two competing workers cannot both win the same event
      const claimRes = await this.provider.execute(
        {
          sql: `UPDATE np_outbox_events SET status = 'leased', leased_by = ${this.p(1)}, lease_until = ${this.p(2)}, updated_at = ${this.p(3)} WHERE event_id = ${this.p(4)} AND (status = 'pending' OR (status = 'leased' AND lease_until <= ${this.p(5)}))`,
          params: [
            { type: "text", value: workerId },
            { type: "instant", value: leaseUntil },
            { type: "instant", value: now },
            { type: "id", value: row.event_id },
            { type: "instant", value: now },
          ],
          operationId: "outbox.claim",
          readOnly: false,
        },
        ctx,
      );
      if (claimRes.affectedRows === 1) {
        const payload =
          typeof row.payload === "string"
            ? (JSON.parse(row.payload) as Record<string, unknown>)
            : (row.payload as Record<string, unknown>);
        claimed.push({
          eventId: row.event_id,
          appId: row.app_id,
          topic: row.topic,
          payload,
          createdAt: row.created_at,
        });
      }
    }
    return claimed;
  }

  public async ack(eventId: string, workerId: string, ctx: ExecutionContext): Promise<void> {
    await this.provider.execute(
      {
        sql: `UPDATE np_outbox_events SET status = 'completed', updated_at = ${this.p(1)} WHERE event_id = ${this.p(2)} AND leased_by = ${this.p(3)}`,
        params: [
          { type: "instant", value: new Date().toISOString() },
          { type: "id", value: eventId },
          { type: "text", value: workerId },
        ],
        operationId: "outbox.ack",
        readOnly: false,
      },
      ctx,
    );
  }

  public async fail(
    eventId: string,
    workerId: string,
    reason: string,
    ctx: ExecutionContext,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.provider.execute(
      {
        sql: `UPDATE np_outbox_events SET attempts = attempts + 1, last_error = ${this.p(1)}, status = CASE WHEN attempts + 1 >= max_attempts THEN 'dead_letter' ELSE 'pending' END, leased_by = NULL, lease_until = NULL, updated_at = ${this.p(2)} WHERE event_id = ${this.p(3)} AND leased_by = ${this.p(4)}`,
        params: [
          { type: "text", value: reason },
          { type: "instant", value: now },
          { type: "id", value: eventId },
          { type: "text", value: workerId },
        ],
        operationId: "outbox.fail",
        readOnly: false,
      },
      ctx,
    );
  }

  /**
   * Consumer-side deduplication: executes `fn` at most once per (eventId, consumerId).
   */
  public async runIdempotentConsumer(
    event: OutboxEvent,
    consumerId: string,
    fn: (event: OutboxEvent) => Promise<void>,
    ctx: ExecutionContext,
  ): Promise<{ readonly executed: boolean }> {
    const existing = await this.provider.execute(
      {
        sql: `SELECT event_id FROM np_event_dedup WHERE event_id = ${this.p(1)} AND consumer_id = ${this.p(2)}`,
        params: [
          { type: "id", value: event.eventId },
          { type: "text", value: consumerId },
        ],
        operationId: "outbox.dedup.check",
        readOnly: true,
      },
      ctx,
    );
    if (existing.rows.length > 0) {
      return { executed: false };
    }
    await fn(event);
    await this.provider.execute(
      {
        sql: `INSERT INTO np_event_dedup (event_id, consumer_id, processed_at) VALUES (${this.p(1)}, ${this.p(2)}, ${this.p(3)})`,
        params: [
          { type: "id", value: event.eventId },
          { type: "text", value: consumerId },
          { type: "instant", value: new Date().toISOString() },
        ],
        operationId: "outbox.dedup.record",
        readOnly: false,
      },
      ctx,
    );
    return { executed: true };
  }
}
