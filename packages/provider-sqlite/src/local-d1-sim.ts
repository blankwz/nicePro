import Database from "better-sqlite3";

export interface LocalD1Prepared {
  bind(...values: unknown[]): LocalD1Prepared;
  all<T = Record<string, unknown>>(): Promise<{
    results?: T[];
    success: boolean;
    error?: string;
    meta?: { changes?: number; last_row_id?: number; rows_read?: number; rows_written?: number };
  }>;
}

export interface LocalD1Database {
  prepare(query: string): LocalD1Prepared;
  batch<T = Record<string, unknown>>(
    statements: LocalD1Prepared[],
  ): Promise<
    Array<{
      results?: T[];
      success: boolean;
      error?: string;
      meta?: { changes?: number; last_row_id?: number; rows_read?: number; rows_written?: number };
    }>
  >;
}

/**
 * Local D1 Binding test simulator backed by an isolated SQLite file.
 * Strictly for local D1 simulation; NEVER replaces remote D1 verification.
 */
export function createLocalD1Simulator(dbPath: string): { db: LocalD1Database; close: () => void } {
  const sqlite = new Database(dbPath);
  sqlite.pragma("foreign_keys = ON");

  interface InternalStmt extends LocalD1Prepared {
    _sql: string;
    _args: unknown[];
  }

  const runOne = <T>(sql: string, args: unknown[]) => {
    const stmt = sqlite.prepare(sql);
    if (stmt.reader) {
      const rows = stmt.all(...args) as T[];
      return { success: true, results: rows, meta: { rows_read: rows.length, changes: 0 } };
    }
    const info = stmt.run(...args);
    return {
      success: true,
      results: [] as T[],
      meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
    };
  };

  const db: LocalD1Database = {
    prepare(query: string): LocalD1Prepared {
      const s: InternalStmt = {
        _sql: query,
        _args: [],
        bind(...values: unknown[]) {
          s._args = values;
          return s;
        },
        async all<T = Record<string, unknown>>() {
          return runOne<T>(s._sql, s._args);
        },
      };
      return s;
    },
    async batch<T = Record<string, unknown>>(statements: LocalD1Prepared[]) {
      const tx = sqlite.transaction((list: InternalStmt[]) =>
        list.map((s) => runOne<T>(s._sql, s._args)),
      );
      return tx(statements as InternalStmt[]);
    },
  };

  return { db, close: () => sqlite.close() };
}
