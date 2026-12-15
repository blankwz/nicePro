import { NiceProError, parseSecretRef, type ParsedSecretRef } from "@nicepro/core";

export interface SecretResolver {
  resolve(ref: string): string;
  has(ref: string): boolean;
}

export interface DefaultSecretResolverOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly bindings?: Readonly<Record<string, unknown>>;
  readonly secrets?: Readonly<Record<string, string | undefined>>;
}

export class DefaultSecretResolver implements SecretResolver {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly bindings: Readonly<Record<string, unknown>>;
  private readonly secrets: Readonly<Record<string, string | undefined>>;

  constructor(options: DefaultSecretResolverOptions = {}) {
    this.env = options.env ?? {};
    this.bindings = options.bindings ?? {};
    this.secrets = options.secrets ?? {};
  }

  private lookup(parsed: ParsedSecretRef): string | undefined {
    switch (parsed.kind) {
      case "env":
        return this.env[parsed.key];
      case "secret":
        return this.secrets[parsed.key];
      case "binding": {
        const val = this.bindings[parsed.key];
        return typeof val === "string" ? val : undefined;
      }
    }
  }

  public has(ref: string): boolean {
    const parsed = parseSecretRef(ref);
    const val = this.lookup(parsed);
    return val !== undefined && val.length > 0;
  }

  public resolve(ref: string): string {
    const parsed = parseSecretRef(ref);
    const val = this.lookup(parsed);
    if (val === undefined || val.length === 0) {
      throw new NiceProError({
        code: "VALIDATION_ERROR",
        message: `Missing required secret for reference "${parsed.kind}:${parsed.key}"`,
        details: { refKind: parsed.kind, refKey: parsed.key },
      });
    }
    return val;
  }
}

/**
 * Verifies that a remote libSQL URL does not fall back to local `file:` or `:memory:`.
 */
export function assertRemoteLibSqlUrl(url: string): void {
  const trimmed = url.trim().toLowerCase();
  if (
    trimmed.startsWith("file:") ||
    trimmed === ":memory:" ||
    trimmed.startsWith("sqlite:")
  ) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "libSQL remote profile requires a network URL (http/https/libsql/ws/wss), not file: or :memory:",
      details: { reason: "local-url-disallowed" },
    });
  }
  if (
    !trimmed.startsWith("http://") &&
    !trimmed.startsWith("https://") &&
    !trimmed.startsWith("libsql://") &&
    !trimmed.startsWith("ws://") &&
    !trimmed.startsWith("wss://")
  ) {
    throw new NiceProError({
      code: "VALIDATION_ERROR",
      message: "libSQL remote URL must use http://, https://, libsql://, ws://, or wss://",
      details: { reason: "unsupported-scheme" },
    });
  }
}
