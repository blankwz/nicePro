import {
  NiceProError,
  redactString,
  type ProviderDescription,
  type SqlProvider,
  type SqlProviderType,
  type SqlTransport,
} from "@nicepro/core";
import type { SecretResolver } from "@nicepro/config";
import type { ApplicationKernel, SqlDialectFamily } from "@nicepro/query";
import {
  createSqlProviderFromProfile,
  type ProfileConnectionSpec,
} from "@nicepro/provider-factory";

export interface ActiveKernelSlot {
  readonly profile: ProfileConnectionSpec;
  readonly provider: SqlProvider;
  readonly kernel: ApplicationKernel;
  readonly description: ProviderDescription;
  readonly dialect: SqlDialectFamily;
  readonly profileRevision: string;
}

export interface KernelHostStatus {
  readonly active: boolean;
  readonly appId: string;
  readonly profileId: string | null;
  readonly profileRevision: string | null;
  readonly provider: SqlProviderType | null;
  readonly transport: SqlTransport | null;
  readonly dialect: SqlDialectFamily | null;
  readonly backendId: string | null;
  readonly datasetId: string | null;
  readonly maintenanceMode: boolean;
  readonly inFlightRequests: number;
  readonly description: ProviderDescription | null;
}

export interface KernelHostCreateKernelParams {
  readonly sqlProvider: SqlProvider;
  readonly dialect: SqlDialectFamily;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly description: ProviderDescription;
}

export interface KernelHostOptions {
  readonly appId: string;
  readonly secretResolver: SecretResolver;
  readonly createKernel: (params: KernelHostCreateKernelParams) => ApplicationKernel;
  readonly expectedSchemaVersion?: string | null;
  readonly drainTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly initial?: ActiveKernelSlot;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new NiceProError({
              code: "TIMEOUT",
              message: `${label} timed out after ${timeoutMs}ms`,
              retryable: false,
            }),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class KernelHost {
  private readonly appId: string;
  private readonly secretResolver: SecretResolver;
  private readonly createKernel: KernelHostOptions["createKernel"];
  private readonly expectedSchemaVersion: string | null | undefined;
  private readonly drainTimeoutMs: number;
  private readonly connectTimeoutMs: number;

  private slot: ActiveKernelSlot | null;
  private maintenanceMode = false;
  private inFlightRequests = 0;
  private activating = false;
  private revisionCounter = 1;
  private drainWaiters: Array<() => void> = [];

  constructor(options: KernelHostOptions) {
    this.appId = options.appId;
    this.secretResolver = options.secretResolver;
    this.createKernel = options.createKernel;
    this.expectedSchemaVersion = options.expectedSchemaVersion;
    this.drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.slot = options.initial ?? null;
  }

  public current(): ActiveKernelSlot | null {
    return this.slot;
  }

  public isMaintenanceMode(): boolean {
    return this.maintenanceMode;
  }

  public setMaintenanceMode(enabled: boolean): void {
    this.maintenanceMode = Boolean(enabled);
  }

  public getStatus(): KernelHostStatus {
    return {
      active: this.slot !== null,
      appId: this.appId,
      profileId: this.slot?.profile.id ?? null,
      profileRevision: this.slot?.profileRevision ?? null,
      provider: this.slot?.description.provider ?? null,
      transport: this.slot?.description.transport ?? null,
      dialect: this.slot?.dialect ?? null,
      backendId: this.slot?.description.backendId ?? null,
      datasetId: this.slot?.description.datasetId ?? null,
      maintenanceMode: this.maintenanceMode,
      inFlightRequests: this.inFlightRequests,
      description: this.slot?.description ?? null,
    };
  }

  /**
   * Executes a request handler against the current active kernel while tracking in-flight requests
   * and enforcing maintenance read-only protection on writes.
   */
  public async trackRequest<T>(
    isWrite: boolean,
    fn: (slot: ActiveKernelSlot) => Promise<T>,
  ): Promise<T> {
    const activeSlot = this.slot;
    if (!activeSlot) {
      throw new NiceProError({
        code: "UNAVAILABLE",
        message: "No active data source profile; please configure and activate a profile in Console",
      });
    }
    if (this.maintenanceMode && isWrite) {
      throw new NiceProError({
        code: "UNAVAILABLE",
        message: "Service is currently in maintenance read-only mode; write requests are temporarily paused",
      });
    }

    this.inFlightRequests++;
    try {
      return await fn(activeSlot);
    } finally {
      this.inFlightRequests--;
      if (this.inFlightRequests === 0 && this.drainWaiters.length > 0) {
        const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private waitForDrain(timeoutMs: number): Promise<void> {
    if (this.inFlightRequests === 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.drainWaiters.indexOf(onDrained);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        reject(
          new NiceProError({
            code: "TIMEOUT",
            message: `Timed out waiting for ${this.inFlightRequests} in-flight request(s) to drain after ${timeoutMs}ms`,
            retryable: false,
          }),
        );
      }, timeoutMs);

      const onDrained = () => {
        clearTimeout(timer);
        resolve();
      };
      this.drainWaiters.push(onDrained);
    });
  }

  /**
   * Controlled hot-switch to a target profile:
   * 1) Verify datasetId confirmation
   * 2) Instantiate new SqlProvider & run describe() with timeout
   * 3) Verify returned datasetId & schemaVersion
   * 4) Enter maintenance read-only & drain in-flight requests (bounded timeout)
   * 5) Atomically swap active { kernel, provider }
   * 6) Close previous provider & exit maintenance mode
   * Any failure before step 5 rolls back cleanly and keeps the previous backend serving.
   */
  public async activate(
    profile: ProfileConnectionSpec,
    confirmDatasetId: string,
    explicitRevision?: string,
  ): Promise<{
    readonly activeProfileId: string;
    readonly profileRevision: string;
    readonly description: ProviderDescription;
  }> {
    if (this.activating) {
      throw new NiceProError({
        code: "CONFLICT",
        message: "Another profile activation is already in progress",
      });
    }
    if (profile.appId && profile.appId !== this.appId) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Profile appId "${profile.appId}" does not match host appId "${this.appId}"`,
      });
    }
    if (profile.datasetId !== confirmDatasetId) {
      throw new NiceProError({
        code: "CONFLICT",
        message: `Dataset confirmation mismatch: expected "${profile.datasetId}", got "${confirmDatasetId}"`,
      });
    }

    this.activating = true;
    const prevMaintenance = this.maintenanceMode;
    let newProvider: SqlProvider | null = null;
    let swapped = false;

    try {
      newProvider = await createSqlProviderFromProfile(profile, this.secretResolver);
      const description = await withTimeout(
        newProvider.describe(),
        this.connectTimeoutMs,
        `Profile "${profile.id}" activation describe()`,
      );

      if (description.datasetId !== confirmDatasetId) {
        throw new NiceProError({
          code: "CONFLICT",
          message: `Target backend datasetId "${description.datasetId}" does not match confirmDatasetId "${confirmDatasetId}"`,
        });
      }
      if (
        this.expectedSchemaVersion !== undefined &&
        this.expectedSchemaVersion !== null &&
        description.schemaVersion !== null &&
        description.schemaVersion !== this.expectedSchemaVersion
      ) {
        throw new NiceProError({
          code: "CONFLICT",
          message: `Target backend schemaVersion "${description.schemaVersion}" does not match expected "${this.expectedSchemaVersion}"`,
        });
      }

      const dialect: SqlDialectFamily =
        description.provider === "postgres" ? "postgres" : "sqlite-family";
      const nextRevision = explicitRevision ?? `rev-${++this.revisionCounter}`;
      const kernel = this.createKernel({
        sqlProvider: newProvider,
        dialect,
        profileId: profile.id,
        profileRevision: nextRevision,
        description,
      });

      this.maintenanceMode = true;
      await this.waitForDrain(this.drainTimeoutMs);

      const oldSlot = this.slot;
      this.slot = {
        profile,
        provider: newProvider,
        kernel,
        description,
        dialect,
        profileRevision: nextRevision,
      };
      swapped = true;
      this.maintenanceMode = false;

      if (oldSlot) {
        await oldSlot.provider.close().catch(() => undefined);
      }

      return {
        activeProfileId: profile.id,
        profileRevision: nextRevision,
        description,
      };
    } catch (err) {
      if (!swapped) {
        this.maintenanceMode = prevMaintenance;
        if (newProvider) {
          await newProvider.close().catch(() => undefined);
        }
      }
      if (err instanceof NiceProError) {
        throw new NiceProError({
          code: err.code,
          message: redactString(err.message),
          retryable: err.retryable,
          ...(err.details ? { details: err.details } : {}),
        });
      }
      throw new NiceProError({
        code: "UNAVAILABLE",
        message: redactString(err instanceof Error ? err.message : String(err)),
      });
    } finally {
      this.activating = false;
    }
  }

  public async close(): Promise<void> {
    const oldSlot = this.slot;
    this.slot = null;
    if (oldSlot) {
      await oldSlot.provider.close();
    }
  }
}
