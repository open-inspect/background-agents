import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { applyMigrations } from "./migrate";
import {
  CODEX_MIGRATION_SCHEMA_OBJECTS,
  CODEX_MIGRATION_SEED,
  CODEX_MIGRATION_TABLES,
} from "../../test/codex-migration-fixture";

const MIGRATION = "0115_omp_harness.sql";

it("admits omp sessions and automations without changing existing rows", () => {
  const directory = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../terraform/d1/migrations"
  );
  const baseline = mkdtempSync(join(tmpdir(), "omp-migration-"));
  const db = new DatabaseSync(":memory:");
  const snapshot = () =>
    CODEX_MIGRATION_TABLES.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const migrate = (matches: (file: string) => boolean) => {
    for (const file of readdirSync(directory).filter((f) => f.endsWith(".sql") && matches(f))) {
      copyFileSync(join(directory, file), join(baseline, file));
    }
    return applyMigrations(db, baseline);
  };
  try {
    db.exec("PRAGMA foreign_keys=ON");
    // The seed predates 0087, so it goes through every migration since.
    migrate((file) => file < "0087");
    for (const query of CODEX_MIGRATION_SEED) db.exec(query);
    migrate((file) => file < MIGRATION);
    db.exec("UPDATE sessions SET harness='codex' WHERE id='child'");
    expect(() => db.exec("UPDATE sessions SET harness='omp'")).toThrow();
    const before = snapshot();
    const schema = db.prepare(CODEX_MIGRATION_SCHEMA_OBJECTS).all();

    expect(migrate((file) => file === MIGRATION)).toContain(MIGRATION);

    expect(snapshot()).toEqual(before);
    expect(db.prepare(CODEX_MIGRATION_SCHEMA_OBJECTS).all()).toEqual(schema);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const table of ["sessions", "automations"]) {
      db.exec(`UPDATE ${table} SET harness='omp'`);
      expect(() => db.exec(`UPDATE ${table} SET harness='unknown'`)).toThrow();
    }
    db.exec("INSERT INTO sessions (id, created_at, updated_at) VALUES ('default', 1, 1)");
    expect(db.prepare("SELECT harness FROM sessions WHERE id='default'").get()).toEqual({
      harness: "opencode",
    });
  } finally {
    db.close();
    rmSync(baseline, { recursive: true, force: true });
  }
});
