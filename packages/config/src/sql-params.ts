export type ParameterPlaceholderStyle = "qmark" | "dollar";

export interface CompiledSql {
  readonly sql: string;
  readonly paramOrder: readonly string[];
}

/**
 * Lexer-based scanner for named SQL parameters (`:paramName`).
 * Properly skips single-quoted strings (including `''`), double-quoted identifiers,
 * `--` line comments, `/* ... *\/` block comments, `$tag$...$tag$` dollar-quoted strings,
 * and PostgreSQL `::type` casts.
 */
export function compileNamedSqlParams(
  sql: string,
  style: ParameterPlaceholderStyle,
): CompiledSql {
  const out: string[] = [];
  const paramOrder: string[] = [];
  const dollarIndexMap = new Map<string, number>();

  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i]!;
    const next = i + 1 < len ? sql[i + 1] : "";

    // Line comment: -- ...\n
    if (ch === "-" && next === "-") {
      const start = i;
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      out.push(sql.slice(start, i));
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < len) i += 2;
      out.push(sql.slice(start, i));
      continue;
    }

    // Single-quoted string literal: '...' with '' escape
    if (ch === "'") {
      const start = i;
      i++;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push(sql.slice(start, i));
      continue;
    }

    // Double-quoted identifier: "..." with "" escape
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push(sql.slice(start, i));
      continue;
    }

    // PostgreSQL dollar-quoted string: $tag$...$tag$
    if (ch === "$") {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          out.push(sql.slice(i, endIdx + tag.length));
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    // PostgreSQL type cast: ::type -> emit both colons verbatim
    if (ch === ":" && next === ":") {
      out.push("::");
      i += 2;
      continue;
    }

    // Named parameter: :identifier (not preceded by identifier char or colon)
    if (ch === ":" && next !== undefined && /[A-Za-z_]/.test(next)) {
      const prev = i > 0 ? sql[i - 1] : "";
      if (prev && /[A-Za-z0-9_:]/.test(prev)) {
        out.push(ch);
        i++;
        continue;
      }
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_]/.test(sql[end]!)) {
        end++;
      }
      const name = sql.slice(i + 1, end);
      if (style === "qmark") {
        paramOrder.push(name);
        out.push("?");
      } else {
        let idx = dollarIndexMap.get(name);
        if (idx === undefined) {
          idx = paramOrder.length + 1;
          dollarIndexMap.set(name, idx);
          paramOrder.push(name);
        }
        out.push(`$${idx}`);
      }
      i = end;
      continue;
    }

    out.push(ch);
    i++;
  }

  return {
    sql: out.join(""),
    paramOrder,
  };
}

export function extractNamedSqlParams(sql: string): readonly string[] {
  const { paramOrder } = compileNamedSqlParams(sql, "qmark");
  return Array.from(new Set(paramOrder));
}
