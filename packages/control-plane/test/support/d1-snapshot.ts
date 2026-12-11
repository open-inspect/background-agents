import { readD1Migrations, type D1Migration } from "@cloudflare/vitest-plugin";
import { DatabaseSync } from "node:sqlite";

export interface PreparedD1Snapshot {
  migrations: D1Migration[];
  snapshotSql: string;
}

const D1_MIGRATIONS_TABLE = "d1_migrations";
const D1_MIGRATIONS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS "${D1_MIGRATIONS_TABLE}" (
\t\tid         INTEGER PRIMARY KEY AUTOINCREMENT,
\t\tname       TEXT UNIQUE,
\t\tapplied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
\t);`;
const SEED_INSERT_BATCH_SIZE = 500;

const cachedSnapshots = new Map<string, Promise<PreparedD1Snapshot>>();

function escapeIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function formatStringLiteral(value: string): string {
  if (!value.includes("\n") && !value.includes("\r")) {
    return `'${value.replaceAll("'", "''")}'`;
  }
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch !== "\n" && ch !== "\r") continue;
    if (i > start) {
      parts.push(`'${value.slice(start, i).replaceAll("'", "''")}'`);
    }
    parts.push(ch === "\n" ? "char(10)" : "char(13)");
    start = i + 1;
  }
  if (start < value.length) {
    parts.push(`'${value.slice(start).replaceAll("'", "''")}'`);
  }
  return parts.join(" || ");
}

function formatSqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (Number.isFinite(value)) return String(value);
    return value > 0 ? "9e999" : "-9e999";
  }
  if (typeof value === "string") return formatStringLiteral(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  if (value instanceof ArrayBuffer) return `X'${Buffer.from(value).toString("hex")}'`;
  throw new TypeError(`Unsupported SQLite value type in D1 snapshot: ${typeof value}`);
}

function terminateStatement(sql: string): string {
  const trimmed = sql.trimEnd().replace(/;+$/, "");
  const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
  // Keep a trailing inline `--` comment from swallowing the semicolon.
  return lastLine.includes("--") ? `${trimmed}\n;` : `${trimmed};`;
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK;");
  } catch {
    // SQLite may have already rolled back the active transaction.
  }
}

function applyMigrationsToSqlite(db: DatabaseSync, migrations: readonly D1Migration[]): void {
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(D1_MIGRATIONS_TABLE_DDL);
  const insertMigration = db.prepare(`INSERT INTO "${D1_MIGRATIONS_TABLE}" (name) VALUES (?);`);

  for (const migration of migrations) {
    db.exec("BEGIN;");
    try {
      for (const query of migration.queries) {
        if (query.replace(/^\s*--.*/gm, "").trim().length === 0) continue;
        db.exec(query);
      }
      insertMigration.run(migration.name);
      db.exec("COMMIT;");
    } catch (error) {
      rollbackQuietly(db);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to build D1 snapshot at migration ${migration.name}: ${message}`, {
        cause: error,
      });
    }
  }

  const fkViolations = db.prepare("PRAGMA foreign_key_check;").all();
  if (fkViolations.length > 0) {
    throw new Error(
      `Post-migration D1 snapshot failed foreign_key_check: ${JSON.stringify(fkViolations)}`
    );
  }
}

function dumpTableSeedStatements(db: DatabaseSync, tableName: string): string[] {
  const escapedTable = escapeIdentifier(tableName);
  // PRAGMA table_info omits generated columns (hidden != 0), so INSERTs stay valid.
  const columns = db.prepare(`PRAGMA table_info(${escapedTable})`).all() as Array<{ name: string }>;
  if (columns.length === 0) return [];

  const columnList = columns.map((column) => escapeIdentifier(column.name)).join(", ");
  const rows = db.prepare(`SELECT ${columnList} FROM ${escapedTable}`).all() as Array<
    Record<string, unknown>
  >;
  if (rows.length === 0) return [];

  const statements: string[] = [];
  for (let offset = 0; offset < rows.length; offset += SEED_INSERT_BATCH_SIZE) {
    const chunk = rows.slice(offset, offset + SEED_INSERT_BATCH_SIZE);
    const tuples = chunk.map((row) => {
      const values = columns.map((column) => formatSqlLiteral(row[column.name]));
      return `(${values.join(", ")})`;
    });
    statements.push(`INSERT INTO ${escapedTable} (${columnList}) VALUES ${tuples.join(", ")};`);
  }
  return statements;
}

function dumpSqliteSequenceStatements(db: DatabaseSync): string[] {
  const hasSequence =
    db
      .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'`)
      .get() !== undefined;
  if (!hasSequence) return [];

  const rows = db.prepare(`SELECT name, seq FROM sqlite_sequence ORDER BY rowid`).all() as Array<{
    name: string;
    seq: number | bigint;
  }>;
  if (rows.length === 0) return [];

  const tuples = rows.map((row) => `(${formatSqlLiteral(row.name)}, ${formatSqlLiteral(row.seq)})`);
  return [
    "DELETE FROM sqlite_sequence;",
    `INSERT INTO sqlite_sequence (name, seq) VALUES ${tuples.join(", ")};`,
  ];
}

/**
 * Replays `migrations` once in an in-memory SQLite database and dumps the final
 * post-migration schema, seed rows, `d1_migrations` ledger, indexes, views, and
 * triggers as a single SQL script that integration workers can execute in one
 * D1 statement instead of replaying every historical migration.
 */
export function buildD1MigrationSnapshot(migrations: readonly D1Migration[]): string {
  const db = new DatabaseSync(":memory:");
  try {
    applyMigrationsToSqlite(db, migrations);

    const tables = db
      .prepare(
        `SELECT name, sql
         FROM sqlite_schema
         WHERE type = 'table'
           AND sql IS NOT NULL
           AND name NOT LIKE 'sqlite_%'
         ORDER BY rowid`
      )
      .all() as Array<{ name: string; sql: string }>;

    const statements: string[] = ["PRAGMA defer_foreign_keys = TRUE;"];

    for (const { name, sql } of tables) {
      if (/^CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql.trimStart())) {
        throw new Error(`D1 snapshot does not support virtual table "${name}"`);
      }
      statements.push(terminateStatement(sql));
    }

    for (const { name } of tables) {
      statements.push(...dumpTableSeedStatements(db, name));
    }

    statements.push(...dumpSqliteSequenceStatements(db));

    // Create indexes, views, and triggers after seed rows so AFTER INSERT
    // triggers do not fire during snapshot restoration.
    const secondaryObjects = db
      .prepare(
        `SELECT sql
         FROM sqlite_schema
         WHERE type IN ('index', 'view', 'trigger')
           AND sql IS NOT NULL
         ORDER BY CASE type WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid`
      )
      .all() as Array<{ sql: string }>;

    for (const { sql } of secondaryObjects) {
      statements.push(terminateStatement(sql));
    }

    return statements.join("\n");
  } finally {
    db.close();
  }
}

/**
 * Reads D1 migrations and builds the post-migration SQL snapshot once per
 * `migrationsPath` in the Vitest host process, reusing both across every
 * integration test worker.
 */
export function loadD1MigrationSnapshot(migrationsPath: string): Promise<PreparedD1Snapshot> {
  const existing = cachedSnapshots.get(migrationsPath);
  if (existing !== undefined) return existing;

  const pending = readD1Migrations(migrationsPath)
    .then((migrations) => ({
      migrations,
      snapshotSql: buildD1MigrationSnapshot(migrations),
    }))
    .catch((error) => {
      cachedSnapshots.delete(migrationsPath);
      throw error;
    });

  cachedSnapshots.set(migrationsPath, pending);
  return pending;
}
