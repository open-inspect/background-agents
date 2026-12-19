import { readD1Migrations, type D1Migration } from "@cloudflare/vitest-plugin";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { buildD1MigrationSnapshot, loadD1MigrationSnapshot } from "./d1-snapshot";

const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../../terraform/d1/migrations");

interface SchemaEntry {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
}

function inspectDatabase(db: DatabaseSync) {
  const schema = db
    .prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_schema
       WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
       ORDER BY type, name`
    )
    .all() as unknown as SchemaEntry[];

  const tables = schema.filter((entry) => entry.type === "table").map((entry) => entry.name);
  const rowsByTable: Record<string, unknown[]> = {};
  for (const table of tables) {
    const escaped = `"${table.replaceAll('"', '""')}"`;
    const rows = db.prepare(`SELECT * FROM ${escaped}`).all() as Array<Record<string, unknown>>;
    if (table === "d1_migrations") {
      rowsByTable[table] = rows.map(({ id, name }) => ({ id, name }));
    } else if (rows.length > 0) {
      rowsByTable[table] = rows;
    }
  }

  const hasSequence =
    db
      .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sqlite_sequence'`)
      .get() !== undefined;
  const sequence = hasSequence
    ? db.prepare(`SELECT name, seq FROM sqlite_sequence ORDER BY name`).all()
    : [];

  return {
    schema,
    rowsByTable,
    sequence,
    fkViolations: db.prepare("PRAGMA foreign_key_check;").all(),
  };
}

describe("d1-snapshot", () => {
  it("reproduces the exact schema, seed data, and ledger of all repository migrations", async () => {
    const migrations = await readD1Migrations(MIGRATIONS_DIR);
    const snapshotSql = buildD1MigrationSnapshot(migrations);

    // Build a reference database by replaying every migration sequentially.
    const reference = new DatabaseSync(":memory:");
    try {
      reference.exec("PRAGMA foreign_keys = ON;");
      reference.exec(`CREATE TABLE IF NOT EXISTS "d1_migrations" (
\t\tid         INTEGER PRIMARY KEY AUTOINCREMENT,
\t\tname       TEXT UNIQUE,
\t\tapplied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
\t);`);
      const insertMigration = reference.prepare(`INSERT INTO "d1_migrations" (name) VALUES (?);`);
      for (const migration of migrations) {
        reference.exec("BEGIN;");
        for (const query of migration.queries) {
          if (query.replace(/^\s*--.*/gm, "").trim().length === 0) continue;
          reference.exec(query);
        }
        insertMigration.run(migration.name);
        reference.exec("COMMIT;");
      }

      // Restore the snapshot into a brand-new database.
      const restored = new DatabaseSync(":memory:");
      try {
        restored.exec("PRAGMA foreign_keys = ON;");
        restored.exec("BEGIN;");
        restored.exec(snapshotSql);
        restored.exec("COMMIT;");

        const expected = inspectDatabase(reference);
        const actual = inspectDatabase(restored);

        expect(actual.fkViolations).toEqual([]);
        expect(actual.schema).toEqual(expected.schema);
        expect(actual.rowsByTable).toEqual(expected.rowsByTable);
        expect(actual.sequence).toEqual(expected.sequence);
        expect(actual.rowsByTable["d1_migrations"]).toHaveLength(migrations.length);
      } finally {
        restored.close();
      }
    } finally {
      reference.close();
    }
  });

  it("handles generated columns, deferred FKs, triggers, special literals, blobs, and sqlite_sequence", () => {
    const migrations: D1Migration[] = [
      {
        name: "0001_seed_edge_cases.sql",
        queries: [
          // Child table created before parent via deferred FK, plus trailing inline comment.
          `CREATE TABLE child (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            parent_id TEXT NOT NULL REFERENCES parent(id),
            note TEXT,
            payload BLOB,
            computed TEXT GENERATED ALWAYS AS (COALESCE(note, '') || '!') STORED
          ) -- trailing comment`,
          `CREATE TABLE parent (
            id TEXT PRIMARY KEY,
            label TEXT NOT NULL
          )`,
          `CREATE TABLE audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event TEXT NOT NULL
          )`,
          `CREATE TRIGGER child_after_insert AFTER INSERT ON child BEGIN
            INSERT INTO audit_log (event) VALUES ('inserted:' || NEW.parent_id);
          END`,
          `INSERT INTO parent (id, label) VALUES ('p1', 'O''Brien\nline2\r\nliteral\\n')`,
          `INSERT INTO child (parent_id, note, payload) VALUES ('p1', 'hello', X'deadbeef')`,
          // Delete the trigger-created row so audit_log is empty while sqlite_sequence retains seq=1.
          `DELETE FROM audit_log`,
        ],
      },
    ];

    const snapshotSql = buildD1MigrationSnapshot(migrations);
    const restored = new DatabaseSync(":memory:");
    try {
      restored.exec("PRAGMA foreign_keys = ON;");
      restored.exec("BEGIN;");
      restored.exec(snapshotSql);
      restored.exec("COMMIT;");

      expect(restored.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
      expect(restored.prepare("SELECT id, label FROM parent").all()).toEqual([
        { id: "p1", label: "O'Brien\nline2\r\nliteral\\n" },
      ]);
      const childRow = restored
        .prepare("SELECT id, parent_id, note, hex(payload) AS hex, computed FROM child")
        .get() as Record<string, unknown>;
      expect(childRow).toEqual({
        id: 1,
        parent_id: "p1",
        note: "hello",
        hex: "DEADBEEF",
        computed: "hello!",
      });

      // Trigger must NOT have fired during snapshot restore, leaving audit_log empty.
      expect(restored.prepare("SELECT * FROM audit_log").all()).toEqual([]);

      // Trigger MUST fire on subsequent inserts and sqlite_sequence must continue at id=2.
      restored.prepare("INSERT INTO child (parent_id, note) VALUES ('p1', 'after')").run();
      expect(restored.prepare("SELECT id, event FROM audit_log").all()).toEqual([
        { id: 2, event: "inserted:p1" },
      ]);
    } finally {
      restored.close();
    }
  });

  it("memoizes snapshot generation per migrationsPath", async () => {
    const first = loadD1MigrationSnapshot(MIGRATIONS_DIR);
    const second = loadD1MigrationSnapshot(MIGRATIONS_DIR);
    expect(second).toBe(first);
    const resolved = await first;
    expect(resolved.migrations.length).toBeGreaterThan(0);
    expect(resolved.snapshotSql.length).toBeGreaterThan(0);
  });
});
