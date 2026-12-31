import { usableOwners } from "../db/connection-owner";
import {
  ModelProviderAccountStore,
  type ModelProviderAccount,
} from "../db/model-provider-accounts";
import { SessionIndexStore } from "../db/session-index";
import type { SqlDatabase } from "../db/sql-database";
import { personalConnectionOwner } from "../db/user-model-providers";

/**
 * The account a session is bound to, or null when the session may not use it: a personal account
 * serves only its owner's sessions, and only while the workspace allows personal connections.
 */
export async function getSessionProviderAccount(
  db: SqlDatabase,
  sessionId: string,
  accountId: string
): Promise<ModelProviderAccount | null> {
  const session = await new SessionIndexStore(db).get(sessionId);
  const owners = usableOwners(await personalConnectionOwner(db, session?.userId));
  return new ModelProviderAccountStore(db).getById(accountId, owners);
}
