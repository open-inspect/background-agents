import type { HarnessId } from "@open-inspect/shared/harnesses";
import { SUBSCRIPTION_PROVIDER_IDS } from "@open-inspect/shared/types/provider-accounts";
import type { ConnectionOwner } from "../db/connection-owner";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import type { SqlDatabase } from "../db/sql-database";
import { personalConnectionOwner } from "../db/user-model-providers";
import { resolveSessionProviderAuth } from "../session/provider-account-resolution";
import type { SessionModelProviderAuthInput } from "./provider-auth-contracts";

/**
 * A child session's provider auth: the parent's pins it may keep, and its own defaults in place of
 * the others. A child can belong to another user than its parent (the author of the spawning
 * prompt), who may not use the parent owner's personal connections and has defaults of their own,
 * also for providers the parent had no row for.
 */
export async function inheritProviderAuth(
  db: SqlDatabase,
  parentAuth: SessionModelProviderAuthInput[],
  child: {
    parentSessionId: string;
    parentUserId: ConnectionOwner;
    userId: ConnectionOwner;
    harness: HarnessId;
  }
): Promise<SessionModelProviderAuthInput[]> {
  const accounts = new ModelProviderAccountStore(db);
  const usable = await Promise.all(
    parentAuth.map(async (auth) => {
      const connectionId =
        auth.authMode === "provider_account"
          ? auth.providerAccountId
          : auth.authMode === "api_key"
            ? auth.apiKeyAccountId
            : null;
      if (!connectionId) return true;
      const owner = await accounts.findOwner(connectionId);
      return owner === null || owner === (await personalConnectionOwner(db, child.userId));
    })
  );
  const kept = parentAuth
    .filter((_auth, index) => usable[index])
    .map((auth) => ({ ...auth, inheritedFromSessionId: child.parentSessionId }));
  const anotherUser = child.userId !== child.parentUserId;
  const unresolved = SUBSCRIPTION_PROVIDER_IDS.filter(
    (provider) =>
      !kept.some((auth) => auth.provider === provider) &&
      (anotherUser || parentAuth.some((auth) => auth.provider === provider))
  );
  if (unresolved.length === 0) return kept;
  const defaults = await resolveSessionProviderAuth(db, {
    harness: child.harness,
    unattended: true,
    userId: child.userId,
    providers: unresolved,
  });
  return [...kept, ...defaults];
}
