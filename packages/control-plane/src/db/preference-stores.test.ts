import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigrations } from "../node/migrate";
import { createNodeSqlDatabase } from "../node/sqlite-database";
import { DEFAULT_KEYBOARD_SHORTCUTS } from "@open-inspect/shared/types/keyboard-shortcuts";
import { KeyboardShortcutPreferencesStore } from "./keyboard-shortcut-preferences";
import { MemoryPreferenceStore } from "./memory-preferences";
import { SettingTargetMissingError } from "./settings-store";
import type { SqlDatabase } from "./sql-database";

function createDatabase(): SqlDatabase {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(
    sqlite,
    fileURLToPath(new NodeURL("../../../../terraform/d1/migrations", import.meta.url))
  );
  return createNodeSqlDatabase(sqlite);
}

describe("user preference stores", () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = createDatabase();
    await db
      .prepare("INSERT INTO users (id, created_at, updated_at) VALUES ('user_1', 1, 1)")
      .run();
  });

  it("saves personal memory preferences for an existing user", async () => {
    const store = new MemoryPreferenceStore(db);
    await store.set("user_1", { includePersonalMemories: false });
    expect(await store.get("user_1")).toEqual({ includePersonalMemories: false });
  });

  it("refuses a personal memory preference for a user who no longer exists", async () => {
    const store = new MemoryPreferenceStore(db);
    await expect(store.set("gone", { includePersonalMemories: false })).rejects.toThrow(
      SettingTargetMissingError
    );
    expect(await db.prepare("SELECT 1 FROM settings WHERE scope_id = 'gone'").first()).toBeNull();
  });

  it("refuses keyboard shortcuts for a user who no longer exists", async () => {
    const store = new KeyboardShortcutPreferencesStore(db);
    await store.set("user_1", DEFAULT_KEYBOARD_SHORTCUTS);
    await expect(store.set("gone", DEFAULT_KEYBOARD_SHORTCUTS)).rejects.toThrow(
      SettingTargetMissingError
    );
    expect(await db.prepare("SELECT 1 FROM settings WHERE scope_id = 'gone'").first()).toBeNull();
  });
});
