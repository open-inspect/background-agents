import type { MemoryPreferences } from "@open-inspect/shared/types/memories";
import { MEMORY_PREFERENCES_SETTING } from "./setting-definitions";
import { SettingsStore } from "./settings-store";
import type { SqlDatabase } from "./sql-database";
import { sql, type SqlFragment } from "./sql-fragment";

/** Exactly what `set` stores when a user turns personal memory off. */
const PERSONAL_MEMORIES_OFF_JSON = JSON.stringify({ includePersonalMemories: false });

/**
 * True when the user named by `userIdColumn` has personal memory off, for queries that must see
 * the live preference in the same statement.
 */
export function personalMemoriesOff(userIdColumn: SqlFragment): SqlFragment {
  return sql`EXISTS (SELECT 1 FROM settings preference
    WHERE preference.scope_type = 'user' AND preference.scope_id = ${userIdColumn}
      AND preference.setting_category = ${MEMORY_PREFERENCES_SETTING.category}
      AND preference.key = ${MEMORY_PREFERENCES_SETTING.key}
      AND preference.value_json = ${PERSONAL_MEMORIES_OFF_JSON})`;
}

/**
 * Per-user memory preferences: the default new sessions resolve with, and, while personal memory
 * is off, a stop on personal reads and writes in existing sessions. Pinned manifests never change.
 */
export class MemoryPreferenceStore {
  private readonly settings: SettingsStore;

  constructor(db: SqlDatabase) {
    this.settings = new SettingsStore(db);
  }

  /** Missing preferences opt into personal context. */
  async get(userId: string): Promise<MemoryPreferences> {
    const target = { scope: "user", id: userId } as const;
    return (await this.settings.get(MEMORY_PREFERENCES_SETTING, target)).value;
  }

  async set(userId: string, input: MemoryPreferences): Promise<MemoryPreferences> {
    await this.settings.set(MEMORY_PREFERENCES_SETTING, {
      target: { scope: "user", id: userId },
      value: input,
      actorUserId: userId,
      now: Date.now(),
    });
    return input;
  }
}
