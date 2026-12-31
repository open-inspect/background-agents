import type { ConnectionOwner } from "./connection-owner";
import { USER_MODEL_PROVIDERS_SETTING } from "./setting-definitions";
import { SettingsStore } from "./settings-store";
import type { SqlDatabase } from "./sql-database";

/** Whether the workspace lets users connect and use their own model providers. */
export async function userModelProvidersEnabled(db: SqlDatabase): Promise<boolean> {
  return (await new SettingsStore(db).get(USER_MODEL_PROVIDERS_SETTING)).value;
}

export async function setUserModelProvidersEnabled(
  db: SqlDatabase,
  enabled: boolean,
  actorUserId: string
): Promise<void> {
  await new SettingsStore(db).set(USER_MODEL_PROVIDERS_SETTING, {
    value: enabled,
    actorUserId,
    now: Date.now(),
  });
}

/**
 * `userId` when that user's own connections may be used, else null. Every read of personal
 * connections goes through this, so turning the setting off also stops sessions already using them.
 */
export async function personalConnectionOwner(
  db: SqlDatabase,
  userId: string | null | undefined
): Promise<ConnectionOwner> {
  return userId && (await userModelProvidersEnabled(db)) ? userId : null;
}
