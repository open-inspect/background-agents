import type { MemoryPreferences } from "@open-inspect/shared/types/memories";
import { INCLUDE_PERSONAL_MEMORIES_SETTING } from "./setting-definitions";
import {
  ownerExists,
  savedSettingIs,
  SettingOwnerNotFoundError,
  SettingsStore,
} from "./settings-store";
import type { SqlDatabase } from "./sql-database";
import type { SqlFragment } from "./sql-fragment";

/**
 * True when the user named by `userIdColumn` has personal memory off, for queries that must see
 * the live preference in the same statement.
 */
export function personalMemoriesOff(userIdColumn: SqlFragment): SqlFragment {
  return savedSettingIs(INCLUDE_PERSONAL_MEMORIES_SETTING, "user", userIdColumn, false);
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
    const { value } = await this.settings.get(INCLUDE_PERSONAL_MEMORIES_SETTING, target);
    return { includePersonalMemories: value };
  }

  async set(userId: string, input: MemoryPreferences): Promise<MemoryPreferences> {
    const saved = await this.settings.set(INCLUDE_PERSONAL_MEMORIES_SETTING, {
      target: { scope: "user", id: userId },
      value: input.includePersonalMemories,
      actorUserId: userId,
      now: Date.now(),
      guard: ownerExists("users", userId),
    });
    if (!saved) throw new SettingOwnerNotFoundError("user");
    return input;
  }
}
