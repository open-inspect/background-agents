import {
  KEYBOARD_SHORTCUT_PREFERENCES_VERSION,
  keyboardShortcutPreferencesSchema,
  type KeyboardShortcutPreferences,
} from "@open-inspect/shared/types/keyboard-shortcuts";
import { KEYBOARD_SHORTCUTS_SETTING } from "./setting-definitions";
import { ownerExists, SettingOwnerNotFoundError, SettingsStore } from "./settings-store";
import type { SqlDatabase } from "./sql-database";

export class KeyboardShortcutPreferencesStore {
  private readonly settings: SettingsStore;

  constructor(db: SqlDatabase) {
    this.settings = new SettingsStore(db);
  }

  async get(userId: string): Promise<KeyboardShortcutPreferences> {
    const target = { scope: "user", id: userId } as const;
    return (await this.settings.get(KEYBOARD_SHORTCUTS_SETTING, target)).value.shortcuts;
  }

  async set(
    userId: string,
    shortcuts: KeyboardShortcutPreferences
  ): Promise<KeyboardShortcutPreferences> {
    const validated = keyboardShortcutPreferencesSchema.parse(shortcuts);
    const saved = await this.settings.set(KEYBOARD_SHORTCUTS_SETTING, {
      target: { scope: "user", id: userId },
      value: { version: KEYBOARD_SHORTCUT_PREFERENCES_VERSION, shortcuts: validated },
      actorUserId: userId,
      now: Date.now(),
      guard: ownerExists("users", userId),
    });
    if (!saved) throw new SettingOwnerNotFoundError("user");
    return validated;
  }
}
