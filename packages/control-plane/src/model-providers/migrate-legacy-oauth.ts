/**
 * Part of the one-time provider secret migration: turns global legacy scoped OAuth secrets
 * (`OPENAI_OAUTH_*`, `XAI_OAUTH_*`) into subscription provider accounts.
 *
 * Admission counts a provider as connected only through a subscription account or an API key, so
 * a deployment still on legacy OAuth secrets cannot start OpenAI or xAI sessions until they are
 * migrated. The account is created through the regular connect path
 * (`ModelProviderAccountService.create`), exactly as if an administrator pasted the refresh token:
 * the adapter refreshes it once (proving it works and binding the account identity), stores the
 * rotated credential, and the first active account of a provider becomes its default. Refresh
 * tokens rotate, so after a successful connect the legacy secrets are stale and are deleted; the
 * same token is never left in both systems.
 *
 * Only global secrets are migrated: a repository or environment scoped refresh token may belong
 * to a different account, so those are reported as leftovers for an administrator to review.
 * Results never carry secret values.
 */

import type {
  LegacyOAuthMigrationOutcome,
  MigrationScopeRef,
} from "@open-inspect/shared/model-providers";
import type { ConnectModelProviderAccountRequest } from "@open-inspect/shared/types/provider-accounts";
import { decryptToken, generateId } from "../auth/crypto";
import { extractOpenAIAccountId } from "../auth/openai";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import type { ModelProviderAccountAdapterRegistry } from "../auth/model-provider-account-adapters";
import { D1ModelProviderAccountAtomicWriter } from "../db/model-provider-account-atomic-writer";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import { ProviderCredentialStore } from "../db/provider-account-credentials";
import type { SqlDatabase } from "../db/sql-database";
import { listLegacyProviderCredentials } from "../model-provider-accounts/legacy-provider-credentials";
import { ModelProviderAccountService } from "../model-provider-accounts/service";
import { createLogger } from "../logger";
import type { Env } from "../types";
import { getModelProviderConnectionStatuses } from "./connection-status";

const logger = createLogger("model-provider-legacy-oauth-migration");

export type LegacyOAuthProvider = "openai" | "xai";

/** The global secrets each provider's legacy OAuth path read, refresh token first. */
export const LEGACY_OAUTH_KEYS: Record<LegacyOAuthProvider, readonly string[]> = {
  openai: [
    "OPENAI_OAUTH_REFRESH_TOKEN",
    "OPENAI_OAUTH_ACCESS_TOKEN",
    "OPENAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT",
    "OPENAI_OAUTH_ACCOUNT_ID",
  ],
  xai: ["XAI_OAUTH_REFRESH_TOKEN", "XAI_OAUTH_ACCESS_TOKEN", "XAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT"],
};

const LEGACY_OAUTH_PROVIDERS = Object.keys(LEGACY_OAUTH_KEYS) as LegacyOAuthProvider[];

const ACCOUNT_DISPLAY_NAMES: Record<LegacyOAuthProvider, string> = {
  openai: "ChatGPT (migrated)",
  xai: "SuperGrok (migrated)",
};

export interface LegacyOAuthPlanEntry {
  provider: LegacyOAuthProvider;
  outcome: LegacyOAuthMigrationOutcome;
  /** Set when the outcome is "migrated": the connect request to make. */
  request?: ConnectModelProviderAccountRequest;
  /** Global keys of this provider that exist, deleted once the account is connected. */
  keys: string[];
}

/**
 * Decide what to migrate from the decrypted global legacy secrets. A provider is left alone when it
 * has no global refresh token, already has an active subscription account (its default then wins
 * over the legacy path anyway), or (OpenAI) has no account identity to bind: the connect path
 * requires the ChatGPT account id, taken from `OPENAI_OAUTH_ACCOUNT_ID` or the cached access token.
 */
export function planLegacyOAuthMigration(
  globalSecrets: ReadonlyMap<string, string>,
  undecryptable: ReadonlySet<string>,
  subscribed: ReadonlySet<string>
): LegacyOAuthPlanEntry[] {
  return LEGACY_OAUTH_PROVIDERS.flatMap((provider): LegacyOAuthPlanEntry[] => {
    const [refreshKey] = LEGACY_OAUTH_KEYS[provider];
    const keys = LEGACY_OAUTH_KEYS[provider].filter(
      (key) => globalSecrets.has(key) || undecryptable.has(key)
    );
    if (undecryptable.has(refreshKey)) return [{ provider, outcome: "decrypt_failed", keys }];
    const refreshToken = globalSecrets.get(refreshKey);
    if (!refreshToken) return [];
    if (subscribed.has(provider)) return [{ provider, outcome: "already_connected", keys }];
    const displayName = ACCOUNT_DISPLAY_NAMES[provider];
    if (provider === "xai") {
      return [
        { provider, outcome: "migrated", keys, request: { provider, displayName, refreshToken } },
      ];
    }
    const accessToken = globalSecrets.get("OPENAI_OAUTH_ACCESS_TOKEN");
    const accountId =
      globalSecrets.get("OPENAI_OAUTH_ACCOUNT_ID") ||
      (accessToken
        ? extractOpenAIAccountId({ access_token: accessToken, refresh_token: refreshToken })
        : undefined);
    if (!accountId) return [{ provider, outcome: "incomplete", keys }];
    return [
      {
        provider,
        outcome: "migrated",
        keys,
        request: { provider, displayName, refreshToken, accountId },
      },
    ];
  });
}

export interface LegacyOAuthMigrationResult {
  subscriptions: Array<{ provider: LegacyOAuthProvider; outcome: LegacyOAuthMigrationOutcome }>;
  deleted: Array<{ scope: MigrationScopeRef; key: string }>;
  leftovers: Array<{ scope: MigrationScopeRef; key: string }>;
}

export interface LegacyOAuthMigrationDeps {
  /** Provider adapters that refresh the token; tests stub the provider call. */
  adapters?: ModelProviderAccountAdapterRegistry;
}

function accountService(
  db: SqlDatabase,
  env: Env,
  adapters: ModelProviderAccountAdapterRegistry
): ModelProviderAccountService {
  return new ModelProviderAccountService(
    new ModelProviderAccountStore(db),
    new ProviderCredentialStore(db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY),
    new D1ModelProviderAccountAtomicWriter(db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY),
    adapters,
    { generateId: () => generateId(), now: () => Date.now() }
  );
}

async function loadGlobalLegacySecrets(
  db: SqlDatabase,
  encryptionKey: string
): Promise<{ secrets: Map<string, string>; undecryptable: Set<string> }> {
  const keys = LEGACY_OAUTH_PROVIDERS.flatMap((provider) => LEGACY_OAUTH_KEYS[provider]);
  const result = await db
    .prepare(
      `SELECT key, encrypted_value FROM global_secrets WHERE key IN (${keys.map(() => "?").join(", ")})`
    )
    .bind(...keys)
    .all<{ key: string; encrypted_value: string }>();
  const secrets = new Map<string, string>();
  const undecryptable = new Set<string>();
  for (const row of result.results ?? []) {
    try {
      const value = await decryptToken(row.encrypted_value, encryptionKey);
      if (value !== "") secrets.set(row.key, value);
    } catch {
      undecryptable.add(row.key);
    }
  }
  return { secrets, undecryptable };
}

function scopedLeftovers(
  locations: Awaited<ReturnType<typeof listLegacyProviderCredentials>>,
  provider: LegacyOAuthProvider
): Array<{ scope: MigrationScopeRef; key: string }> {
  return locations.flatMap((location) => {
    if (location.scope === "global" || !LEGACY_OAUTH_KEYS[provider].includes(location.key))
      return [];
    return [
      {
        scope:
          location.scope === "repository"
            ? { kind: "repo" as const, id: location.repository }
            : { kind: "environment" as const, id: location.scopeId },
        key: location.key,
      },
    ];
  });
}

/** Migrate global legacy OAuth secrets, or with `dryRun` only report what would happen. */
export async function migrateLegacyOAuthSecrets(
  options: {
    db: SqlDatabase;
    env: Env;
    encryptionKey: string;
    actor: { userId: string | null };
    dryRun: boolean;
  },
  deps: LegacyOAuthMigrationDeps = {}
): Promise<LegacyOAuthMigrationResult> {
  const { db, env, encryptionKey, actor, dryRun } = options;
  const { secrets, undecryptable } = await loadGlobalLegacySecrets(db, encryptionKey);
  const result: LegacyOAuthMigrationResult = { subscriptions: [], deleted: [], leftovers: [] };
  if (secrets.size === 0 && undecryptable.size === 0) return result;

  const statuses = await getModelProviderConnectionStatuses(db, env);
  const subscribed = new Set<string>(
    statuses.filter((status) => status.subscription?.connected).map((status) => status.id)
  );
  const plan = planLegacyOAuthMigration(secrets, undecryptable, subscribed);
  const locations = plan.some((entry) => entry.outcome === "migrated")
    ? await listLegacyProviderCredentials(db)
    : [];
  const accounts = accountService(db, env, deps.adapters ?? modelProviderAccountAdapterRegistry);

  for (const entry of plan) {
    let outcome = entry.outcome;
    if (outcome === "migrated" && !dryRun) {
      try {
        if (!actor.userId) throw new Error("A signed-in administrator is required");
        await accounts.create(entry.request!, actor.userId);
      } catch (e) {
        // The legacy secrets stay: either the token was refused (nothing changed) or the
        // service reported a consumed credential, which the administrator must reconnect.
        logger.error("legacy_oauth_migration.connect_failed", {
          provider: entry.provider,
          error: e instanceof Error ? e.message : String(e),
        });
        outcome = "connect_failed";
      }
    }
    result.subscriptions.push({ provider: entry.provider, outcome });
    if (outcome !== "migrated") continue;
    result.deleted.push(...entry.keys.map((key) => ({ scope: { kind: "global" as const }, key })));
    result.leftovers.push(...scopedLeftovers(locations, entry.provider));
    if (!dryRun && entry.keys.length > 0) {
      await db.batch(
        entry.keys.map((key) => db.prepare("DELETE FROM global_secrets WHERE key = ?").bind(key))
      );
    }
  }
  logger.info("legacy_oauth_migration.completed", {
    dry_run: dryRun,
    subscriptions: result.subscriptions,
  });
  return result;
}
