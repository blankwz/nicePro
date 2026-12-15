const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|authorization|cookie|api[_-]?key|dsn|connection[_-]?string|auth[_-]?token|private[_-]?key|credential)/i;

const DSN_CREDENTIAL_PATTERN = /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const BASIC_PATTERN = /(Basic\s+)[A-Za-z0-9+/=]+/gi;
const COOKIE_ASSIGN_PATTERN = /(Cookie:\s*)[^\r\n]+/gi;

export function redactString(input: string): string {
  return input
    .replace(DSN_CREDENTIAL_PATTERN, `$1***:${REDACTED}@`)
    .replace(BEARER_PATTERN, `$1${REDACTED}`)
    .replace(BASIC_PATTERN, `$1${REDACTED}`)
    .replace(COOKIE_ASSIGN_PATTERN, `$1${REDACTED}`);
}

export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[CIRCULAR]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactValue(val, seen);
    }
  }
  return out;
}
