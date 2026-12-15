import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import pg from "pg";
import * as libsql from "@libsql/client";

function runNodeProbe(): void {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "nicepro-p0-sqlite-"));
  const dbPath = path.join(probeDir, "probe.sqlite");

  try {
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    const sqliteVersionRow = db.prepare("SELECT sqlite_version() AS version").get() as {
      version: string;
    };
    const journalRow = db.pragma("journal_mode", { simple: true }) as string;

    db.exec("CREATE TABLE probe_items (id TEXT PRIMARY KEY, val INTEGER NOT NULL CHECK (val >= 0))");
    db.prepare("INSERT INTO probe_items (id, val) VALUES (?, ?)").run("row-1", 42);

    // Verify atomic transaction rollback on constraint failure
    const tx = db.transaction(() => {
      db.prepare("INSERT INTO probe_items (id, val) VALUES (?, ?)").run("row-2", 10);
      db.prepare("INSERT INTO probe_items (id, val) VALUES (?, ?)").run("row-3", -1);
    });
    let rollbackVerified = false;
    try {
      tx();
    } catch {
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM probe_items").get() as { cnt: number };
      rollbackVerified = countRow.cnt === 1;
    }

    db.close();

    const report = {
      ok: rollbackVerified,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      sqlite: {
        driver: "better-sqlite3",
        sqliteVersion: sqliteVersionRow.version,
        journalMode: journalRow,
        rollbackVerified,
      },
      driversLoaded: {
        pgPoolConstructor: typeof pg.Pool === "function",
        libsqlCreateClient: typeof libsql.createClient === "function",
      },
    };

    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

runNodeProbe();
