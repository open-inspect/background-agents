import {
  getModelProvider,
  type ApiKeyFieldValue,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { describeApiKeyFields } from "../model-providers/credential-identity";
import { decryptProviderAccountPayload } from "../auth/provider-account-crypto";
import { generateId } from "../auth/crypto";
import {
  API_KEY_CREDENTIAL_SCHEMA_VERSION,
  apiKeyCredentialPayloadSchema,
} from "../model-provider-accounts/provider-auth-contracts";
import type { ProviderApiKeyLookup } from "../model-provider-accounts/selection-policy";
import type { Env } from "../types";

/** The slice of Env the store needs; any full Env satisfies it. */
type StoreEnv = Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY">;
import { ProviderDefaultStore } from "./provider-account-defaults";
import { D1ModelProviderAccountAtomicWriter } from "./model-provider-account-atomic-writer";
import type { SqlDatabase } from "./sql-database";
import {
  WORKSPACE_OWNERS,
  ownerCondition,
  type ConnectionOwner,
  type ConnectionOwners,
} from "./connection-owner";

/**
 * Provider API keys: any number of active `auth_kind = 'api_key'` rows in
 * model_provider_accounts per provider and owner (the workspace or one user), each with an
 * encrypted `{ kind: "api_key", fields }` payload bound to the account and provider. One of them
 * is that owner's default API key for the provider (model_provider_account_defaults).
 */

export class ProviderApiKeyNotFoundError extends Error {
  constructor(provider: ModelProviderId) {
    super(`No such API key is stored for ${provider}`);
  }
}

export class ProviderApiKeyConflictError extends Error {
  constructor(provider: ModelProviderId) {
    super(`The ${provider} API key was changed concurrently`);
  }
}

const WRITE_ATTEMPTS = 2;
export const DEFAULT_API_KEY_DISPLAY_NAME = "API key";

interface StoredRow {
  id: string;
  encrypted_payload: string;
  credential_schema_version: number;
  credential_version: number;
  display_name: string;
  created_at: number;
  created_by_name: string | null;
}

export interface StoredApiKey {
  accountId: string;
  credentialVersion: number;
  displayName: string;
  /** Who added the key (display name, else email) and when. */
  createdByName: string | null;
  createdAt: number;
  fields: Record<string, ApiKeyFieldValue>;
}

/** Active keys of a provider and one owner; `keyId` narrows to one. */
const SELECT_KEYS = `SELECT accounts.id, credentials.encrypted_payload,
       credentials.credential_schema_version, credentials.credential_version,
       accounts.display_name, accounts.created_at,
       COALESCE(NULLIF(TRIM(users.display_name), ''), users.email) AS created_by_name
FROM model_provider_accounts AS accounts
JOIN model_provider_account_credentials AS credentials
  ON credentials.provider_account_id = accounts.id
LEFT JOIN users ON users.id = accounts.created_by
WHERE accounts.provider = ? AND accounts.auth_kind = 'api_key'
  AND accounts.owner_user_id IS ?
  AND accounts.archived_at IS NULL AND accounts.status = 'active'`;
const ORDER_OLDEST_FIRST = " ORDER BY accounts.created_at, accounts.id";

async function decryptRow(env: StoreEnv, provider: ModelProviderId, row: StoredRow) {
  if (row.credential_schema_version !== API_KEY_CREDENTIAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported ${provider} API key schema version`);
  }
  const payload = apiKeyCredentialPayloadSchema.parse(
    await decryptProviderAccountPayload(
      row.encrypted_payload,
      env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY,
      {
        providerAccountId: row.id,
        provider,
        credentialSchemaVersion: row.credential_schema_version,
      }
    )
  );
  return {
    accountId: row.id,
    credentialVersion: row.credential_version,
    displayName: row.display_name,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    fields: payload.fields,
  } satisfies StoredApiKey;
}

async function readStored(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  keyId: string,
  owner: ConnectionOwner
): Promise<StoredApiKey | null> {
  const row = await db
    .prepare(`${SELECT_KEYS} AND accounts.id = ?`)
    .bind(provider, owner, keyId)
    .first<StoredRow>();
  return row ? decryptRow(env, provider, row) : null;
}

/** The id of the owner's default API key for the provider, or null when it has none. */
export async function readDefaultApiKeyId(
  db: SqlDatabase,
  provider: ModelProviderId,
  owner: ConnectionOwner = null
): Promise<string | null> {
  // Defaults are read only through ProviderDefaultStore, the one place a scoped default plugs in.
  return (await new ProviderDefaultStore(db, owner).get(provider))?.defaultApiKeyAccountId ?? null;
}

async function selectKeyRows(db: SqlDatabase, provider: ModelProviderId, owner: ConnectionOwner) {
  const [rows, defaultId] = await Promise.all([
    db
      .prepare(SELECT_KEYS + ORDER_OLDEST_FIRST)
      .bind(provider, owner)
      .all<StoredRow>(),
    readDefaultApiKeyId(db, provider, owner),
  ]);
  return { rows: rows.results, defaultId };
}

/** An owner's active keys of a provider with decrypted fields, oldest first; each flagged `isDefault`. */
export async function listProviderApiKeys(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  owner: ConnectionOwner = null
): Promise<Array<StoredApiKey & { isDefault: boolean }>> {
  const { rows, defaultId } = await selectKeyRows(db, provider, owner);
  const keys: Array<StoredApiKey & { isDefault: boolean }> = [];
  for (const row of rows) {
    keys.push({ ...(await decryptRow(env, provider, row)), isDefault: row.id === defaultId });
  }
  return keys;
}

/**
 * Like listProviderApiKeys, but a key that cannot be decrypted becomes an `unreadable` entry
 * instead of failing the whole list, so it can still be shown and deleted.
 */
export async function listProviderApiKeysTolerant(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  owner: ConnectionOwner = null
): Promise<
  Array<
    | (StoredApiKey & { isDefault: boolean; unreadable?: false })
    | {
        accountId: string;
        displayName: string;
        createdByName: string | null;
        createdAt: number;
        isDefault: boolean;
        unreadable: true;
      }
  >
> {
  const { rows, defaultId } = await selectKeyRows(db, provider, owner);
  return Promise.all(
    rows.map(async (row) => {
      const isDefault = row.id === defaultId;
      try {
        return { ...(await decryptRow(env, provider, row)), isDefault };
      } catch {
        return {
          accountId: row.id,
          displayName: row.display_name,
          createdByName: row.created_by_name,
          createdAt: row.created_at,
          isDefault,
          unreadable: true,
        };
      }
    })
  );
}

/**
 * One of the owner's keys: the key `keyId`, or their default API key when omitted. The default
 * falls back to the oldest key if the default row is missing or points at nothing usable.
 */
export async function readProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  keyId?: string,
  owner: ConnectionOwner = null
): Promise<{ id: string; fields: Record<string, ApiKeyFieldValue>; displayName: string } | null> {
  let stored: StoredApiKey | null;
  if (keyId !== undefined) {
    stored = await readStored(db, env, provider, keyId, owner);
  } else {
    const defaultId = await readDefaultApiKeyId(db, provider, owner);
    stored = defaultId ? await readStored(db, env, provider, defaultId, owner) : null;
    if (!stored) {
      const oldest = await db
        .prepare(`${SELECT_KEYS}${ORDER_OLDEST_FIRST} LIMIT 1`)
        .bind(provider, owner)
        .first<StoredRow>();
      stored = oldest ? await decryptRow(env, provider, oldest) : null;
    }
  }
  return stored
    ? { id: stored.accountId, fields: stored.fields, displayName: stored.displayName }
    : null;
}

/** Whether `keyId` is an active API key of the provider among `owners`; nothing is decrypted. */
export async function apiKeyExists(
  db: SqlDatabase,
  provider: ModelProviderId,
  keyId: string,
  owners: ConnectionOwners = WORKSPACE_OWNERS
): Promise<boolean> {
  const owned = ownerCondition("owner_user_id", owners);
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM model_provider_accounts
       WHERE id = ? AND provider = ? AND auth_kind = 'api_key' AND archived_at IS NULL
         AND status = 'active' AND ${owned.sql}`
    )
    .bind(keyId, provider, ...owned.params)
    .first<{ ok: number }>();
  return row !== null;
}

/**
 * Whether `owners` have any active API key of the provider; nothing is decrypted. A session with
 * no key pinned runs on a default key, else the oldest (see readProviderApiKey), so this is
 * exactly whether such a session gets an API key.
 */
export async function hasActiveApiKey(
  db: SqlDatabase,
  provider: ModelProviderId,
  owners: ConnectionOwners = WORKSPACE_OWNERS
): Promise<boolean> {
  const owned = ownerCondition("owner_user_id", owners);
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM model_provider_accounts
       WHERE provider = ? AND auth_kind = 'api_key' AND archived_at IS NULL AND status = 'active'
         AND ${owned.sql}
       LIMIT 1`
    )
    .bind(provider, ...owned.params)
    .first<{ ok: number }>();
  return row !== null;
}

/** The selection policy's view of the stored API keys. */
export function providerApiKeyLookup(
  db: SqlDatabase,
  owners: ConnectionOwners = WORKSPACE_OWNERS
): ProviderApiKeyLookup {
  return {
    exists: (provider, keyId) => apiKeyExists(db, provider, keyId, owners),
    hasAny: (provider) => hasActiveApiKey(db, provider, owners),
  };
}

/** Providers with an active API key among `owners`, by name only: nothing is decrypted. */
export async function listConfiguredApiKeyProviders(
  db: SqlDatabase,
  owners: ConnectionOwners = WORKSPACE_OWNERS
): Promise<ModelProviderId[]> {
  const owned = ownerCondition("owner_user_id", owners);
  const rows = await db
    .prepare(
      `SELECT DISTINCT provider FROM model_provider_accounts
       WHERE auth_kind = 'api_key' AND archived_at IS NULL AND status = 'active' AND ${owned.sql}`
    )
    .bind(...owned.params)
    .all<{ provider: ModelProviderId }>();
  return rows.results.map((row) => row.provider);
}

function writer(
  db: SqlDatabase,
  env: StoreEnv,
  owner: ConnectionOwner = null
): D1ModelProviderAccountAtomicWriter {
  return new D1ModelProviderAccountAtomicWriter(db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY, owner);
}

/** `base`, then "base 2", ...: the first name the provider's other keys do not already use. */
async function uniqueDisplayName(
  db: SqlDatabase,
  provider: ModelProviderId,
  base: string,
  owner: ConnectionOwner,
  excludeKeyId?: string
): Promise<string> {
  const rows = await db
    .prepare(
      `SELECT display_name FROM model_provider_accounts
       WHERE provider = ? AND owner_user_id IS ? AND auth_kind = 'api_key' AND archived_at IS NULL
         AND id != ?`
    )
    .bind(provider, owner, excludeKeyId ?? "")
    .all<{ display_name: string }>();
  const used = new Set(rows.results.map((row) => row.display_name));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`;
    if (!used.has(name)) return name;
  }
}

/** The name derived from the credential itself (a service account's email), if it has one. */
function derivedName(provider: ModelProviderId, fields: Record<string, ApiKeyFieldValue>) {
  const definition = getModelProvider(provider);
  return definition ? describeApiKeyFields(definition, fields).defaultName : undefined;
}

/** Overlay `patch` on `base`; an empty string clears the field. */
export function overlayApiKeyFields(
  base: Record<string, ApiKeyFieldValue>,
  patch: Record<string, ApiKeyFieldValue>
): Record<string, ApiKeyFieldValue> {
  const merged = { ...base, ...patch };
  for (const [name, value] of Object.entries(merged)) {
    if (value === "") delete merged[name];
  }
  return merged;
}

/**
 * Add a key: named `displayName`, else the name its credential implies (a service account's
 * email), else "API key"; a taken default name gets " 2", " 3", ... The provider's
 * first key becomes its default API key (and its default connection when it has none).
 * Returns the new key's id.
 */
export async function createProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  fields: Record<string, ApiKeyFieldValue>,
  actor: { userId: string | null },
  displayName?: string,
  owner: ConnectionOwner = null
): Promise<string> {
  const id = generateId(16);
  const merged = overlayApiKeyFields({}, fields);
  await writer(db, env, owner).createApiKeyAccount({
    id,
    provider,
    displayName:
      displayName ??
      (await uniqueDisplayName(
        db,
        provider,
        derivedName(provider, merged) ?? DEFAULT_API_KEY_DISPLAY_NAME,
        owner
      )),
    actorId: actor.userId,
    payload: { kind: "api_key", fields: overlayApiKeyFields({}, fields) },
    now: Date.now(),
  });
  return id;
}

/**
 * Create-only: stores the key unless the provider already has one, and never touches a stored
 * key. Returns false when the provider has a key, including one created concurrently.
 */
export async function createProviderApiKeyIfAbsent(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  fields: Record<string, ApiKeyFieldValue>,
  actor: { userId: string | null }
): Promise<boolean> {
  return writer(db, env).createApiKeyAccount({
    id: generateId(16),
    provider,
    displayName: DEFAULT_API_KEY_DISPLAY_NAME,
    actorId: actor.userId,
    payload: { kind: "api_key", fields: overlayApiKeyFields({}, fields) },
    now: Date.now(),
    onlyIfNoKeys: true,
  });
}

/**
 * Merge: fields omitted from `patch` (secrets included) keep their stored values; the key may be
 * renamed in the same write. Retries once when a concurrent writer wins.
 */
export async function mergeProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  keyId: string,
  patch: Record<string, ApiKeyFieldValue>,
  actor: { userId: string | null },
  displayName?: string,
  owner: ConnectionOwner = null
): Promise<void> {
  const atomic = writer(db, env, owner);
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const stored = await readStored(db, env, provider, keyId, owner);
    if (!stored) throw new ProviderApiKeyNotFoundError(provider);
    const fields = overlayApiKeyFields(stored.fields, patch);
    let name = displayName;
    if (name === undefined) {
      // A name still equal to the one the old credential implied (or that name plus a de-dup " N")
      // follows the credential.
      const oldName = derivedName(provider, stored.fields);
      const newName = derivedName(provider, fields);
      if (
        oldName &&
        newName &&
        oldName !== newName &&
        (stored.displayName === oldName ||
          (stored.displayName.startsWith(`${oldName} `) &&
            /^\d+$/.test(stored.displayName.slice(oldName.length + 1))))
      ) {
        name = await uniqueDisplayName(db, provider, newName, owner, keyId);
      }
    }
    const replaced = await atomic.replaceApiKeyCredential({
      accountId: stored.accountId,
      provider,
      expectedCredentialVersion: stored.credentialVersion,
      actorId: actor.userId,
      payload: { kind: "api_key", fields },
      now: Date.now(),
      displayName: name,
    });
    if (replaced) return;
  }
  throw new ProviderApiKeyConflictError(provider);
}

/** Rename a key without touching its credential. */
export async function renameProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  keyId: string,
  displayName: string,
  actor: { userId: string | null },
  owner: ConnectionOwner = null
): Promise<void> {
  if (
    !(await writer(db, env, owner).renameApiKeyAccount(
      provider,
      keyId,
      displayName,
      actor.userId,
      Date.now()
    ))
  ) {
    throw new ProviderApiKeyNotFoundError(provider);
  }
}

/**
 * Delete a key. When it was the default API key the oldest remaining key takes over (and the
 * default connection, if it was this key).
 */
export async function deleteProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  keyId: string,
  owner: ConnectionOwner = null
): Promise<boolean> {
  return writer(db, env, owner).deleteApiKeyAccount(provider, keyId, Date.now());
}
