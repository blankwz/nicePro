export const CANONICAL_ERROR_CODES = [
  "NOT_FOUND",
  "CONFLICT",
  "CONSTRAINT",
  "UNAUTHORIZED",
  "RATE_LIMITED",
  "TIMEOUT",
  "UNAVAILABLE",
  "UNSUPPORTED_CAPABILITY",
  "COMMIT_UNKNOWN",
  "VALIDATION_ERROR",
  "INTERNAL_ERROR",
] as const;

export type CanonicalErrorCode = (typeof CANONICAL_ERROR_CODES)[number];

export interface NiceProErrorOptions {
  readonly code: CanonicalErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

export class NiceProError extends Error {
  public readonly code: CanonicalErrorCode;
  public readonly retryable: boolean;
  public readonly details?: Readonly<Record<string, unknown>>;

  constructor(options: NiceProErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "NiceProError";
    this.code = options.code;
    // COMMIT_UNKNOWN and non-idempotent writes must never default to retryable.
    this.retryable = options.code === "COMMIT_UNKNOWN" ? false : (options.retryable ?? false);
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function errorCodeToHttpStatus(code: CanonicalErrorCode): number {
  switch (code) {
    case "VALIDATION_ERROR":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
    case "CONSTRAINT":
      return 409;
    case "RATE_LIMITED":
      return 429;
    case "UNSUPPORTED_CAPABILITY":
      return 501;
    case "UNAVAILABLE":
    case "COMMIT_UNKNOWN":
      return 503;
    case "TIMEOUT":
      return 504;
    case "INTERNAL_ERROR":
      return 500;
  }
}
