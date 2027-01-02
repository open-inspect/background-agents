import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { OpenAIModelProviderAccountAdapter } from "../../src/auth/model-provider-account-openai-adapter";
import { D1ModelProviderAccountAtomicWriter } from "../../src/db/model-provider-account-atomic-writer";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import {
  ProviderAccountAuthorizationStore,
  type ProcessingProviderAuthorization,
} from "../../src/db/provider-account-authorizations";
import { ProviderCredentialStore } from "../../src/db/provider-account-credentials";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { ProviderDeviceAuthorizationFinalizer } from "../../src/model-provider-accounts/device-authorization-finalizer";
import { cleanD1Tables } from "./cleanup";

const WORKSPACE = "workspace-1";
const USER = "admin";
const NOW = 1_800_000_000_000;

const ada = { externalUserId: "chatgpt-ada", metadata: { email: "ada@example.com" } };
const grace = { externalUserId: "chatgpt-grace", metadata: { email: "grace@example.com" } };

let nextId = 0;
const newId = () => (++nextId).toString(16).padStart(32, "0");

const accounts = () => new ModelProviderAccountStore(env.DB);
const credentials = () =>
  new ProviderCredentialStore(env.DB, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY!);

/** Connect as `person`, as if they had approved the device code. */
async function connect(
  person: { externalUserId?: string; metadata?: { email: string } },
  refreshToken: string,
  reconnectId?: string
): Promise<boolean> {
  const authorizations = new ProviderAccountAuthorizationStore(env.DB);
  const id = newId() + newId();
  const target = reconnectId ? await accounts().getLifecycleSnapshot(reconnectId) : null;
  const reserved = await authorizations.reserve({
    id,
    userId: USER,
    provider: "openai",
    operation: reconnectId ? "reconnect" : "create",
    providerAccountId: reconnectId ?? null,
    targetAccountStatus: target?.account.status ?? null,
    targetAccountLifecycleVersion: target?.lifecycleVersion ?? null,
    displayName: reconnectId ? null : "ChatGPT account",
    expiresAt: NOW + 600_000,
    now: NOW,
  });
  expect(reserved).toBe(true);
  await env.DB.prepare(
    `UPDATE model_provider_account_authorizations
     SET state = 'processing', processing_owner = 'owner', processing_started_at = ?,
         encrypted_provider_data = 'encrypted', provider_state_version = 1,
         interval_ms = 5000
     WHERE id = ?`
  )
    .bind(NOW, id)
    .run();
  const finalizer = new ProviderDeviceAuthorizationFinalizer(
    accounts(),
    new D1ModelProviderAccountAtomicWriter(env.DB, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY!),
    newId
  );
  return finalizer.finalizeTrustedConnection(
    (await authorizations.getOwned(USER, id)) as ProcessingProviderAuthorization,
    { credential: { refreshToken }, externalAccountId: WORKSPACE, ...person },
    new OpenAIModelProviderAccountAdapter(),
    NOW
  );
}

async function refreshTokenOf(accountId: string): Promise<unknown> {
  const state = await credentials().readCredentialState(accountId, "openai");
  return (state?.payload as { refreshToken?: string } | undefined)?.refreshToken;
}

/** An account connected before the person was recorded. */
async function seedUnrecordedAccount(email?: string): Promise<string> {
  const id = newId();
  await accounts().create({
    id,
    provider: "openai",
    displayName: "Earlier account",
    externalAccountId: WORKSPACE,
    ...(email ? { metadata: { email } } : {}),
    now: NOW,
  });
  await credentials().create({
    providerAccountId: id,
    provider: "openai",
    credentialSchemaVersion: 1,
    payload: { refreshToken: "earlier-secret" },
    now: NOW,
  });
  return id;
}

describe("ChatGPT accounts of people in one workspace", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await env.DB.prepare(
      "INSERT INTO users (id, display_name, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(USER, "Admin", "admin@example.com", NOW, NOW)
      .run();
  });

  it("keeps both people's logins and leaves the default on the first", async () => {
    await expect(connect(ada, "ada-secret")).resolves.toBe(true);
    await expect(connect(grace, "grace-secret")).resolves.toBe(true);

    const adaAccount = await accounts().findByExternalIdentity("openai", WORKSPACE, ada);
    const graceAccount = await accounts().findByExternalIdentity("openai", WORKSPACE, grace);
    expect(await accounts().list("openai")).toHaveLength(2);
    expect(await refreshTokenOf(adaAccount!.id)).toBe("ada-secret");
    expect(await refreshTokenOf(graceAccount!.id)).toBe("grace-secret");
    const { default: current } = await new ProviderDefaultStore(env.DB).lookup("openai");
    expect(current?.providerAccountId).toBe(adaAccount!.id);
  });

  it("updates one person's own account when they connect again", async () => {
    await connect(ada, "ada-secret");
    await connect(grace, "grace-secret");
    await connect(ada, "ada-secret-2");

    const adaAccount = await accounts().findByExternalIdentity("openai", WORKSPACE, ada);
    expect(await accounts().list("openai")).toHaveLength(2);
    expect(await refreshTokenOf(adaAccount!.id)).toBe("ada-secret-2");
  });

  it("does not take over an earlier account that holds a colleague's login", async () => {
    const earlier = await seedUnrecordedAccount("ada@example.com");
    await connect(grace, "grace-secret");

    expect(await accounts().list("openai")).toHaveLength(2);
    expect(await refreshTokenOf(earlier)).toBe("earlier-secret");
  });

  it("does not take over an earlier account whose holder is unknown", async () => {
    const earlier = await seedUnrecordedAccount();
    await connect(grace, "grace-secret");

    expect(await accounts().list("openai")).toHaveLength(2);
    expect(await refreshTokenOf(earlier)).toBe("earlier-secret");
  });

  it("matches an earlier account by email and records the person on it", async () => {
    const earlier = await seedUnrecordedAccount("Ada@Example.com");
    await connect(ada, "ada-secret");

    expect(await accounts().list("openai")).toHaveLength(1);
    expect(await refreshTokenOf(earlier)).toBe("ada-secret");
    expect(await accounts().getLifecycleSnapshot(earlier)).toMatchObject({
      externalUserId: "chatgpt-ada",
    });
  });

  it("refuses a colleague's login on an explicit reconnect", async () => {
    const earlier = await seedUnrecordedAccount("ada@example.com");
    await expect(connect(grace, "grace-secret", earlier)).rejects.toThrow("could not be matched");
    await connect(ada, "ada-secret", earlier);
    await expect(connect(grace, "grace-secret", earlier)).rejects.toThrow("could not be matched");

    expect(await refreshTokenOf(earlier)).toBe("ada-secret");
  });

  it("refuses to reconnect an earlier account whose holder is unknown", async () => {
    const earlier = await seedUnrecordedAccount();
    await expect(connect(grace, "grace-secret", earlier)).rejects.toThrow("could not be matched");

    expect(await refreshTokenOf(earlier)).toBe("earlier-secret");
  });

  it("says when the login already has another account in the workspace", async () => {
    const earlier = await seedUnrecordedAccount();
    await connect(ada, "ada-secret");
    // A refresh can fill in the email after the person connected separately.
    await env.DB.prepare("UPDATE model_provider_accounts SET metadata = ? WHERE id = ?")
      .bind(JSON.stringify(ada.metadata), earlier)
      .run();

    await expect(connect(ada, "ada-secret-2", earlier)).rejects.toThrow(
      "already connected to another account"
    );
    const adaAccount = await accounts().findByExternalIdentity("openai", WORKSPACE, ada);
    expect(await refreshTokenOf(earlier)).toBe("earlier-secret");
    expect(await refreshTokenOf(adaAccount!.id)).toBe("ada-secret");
  });

  it("matches a login that names no user only on the same email", async () => {
    await connect({ metadata: ada.metadata }, "ada-secret");
    await connect({ metadata: ada.metadata }, "ada-secret-2");
    const [account, ...others] = await accounts().list("openai");
    expect(others).toEqual([]);

    await expect(connect({ metadata: grace.metadata }, "grace-secret")).rejects.toThrow();
    await expect(connect({}, "unknown-secret")).rejects.toThrow();
    await expect(connect({}, "unknown-secret", account.id)).rejects.toThrow("could not be matched");
    expect(await refreshTokenOf(account.id)).toBe("ada-secret-2");
  });
});
