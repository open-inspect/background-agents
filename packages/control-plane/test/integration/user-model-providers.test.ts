import { env } from "cloudflare:test";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import type { BuiltInRoleKey } from "@open-inspect/shared/rbac";
import { beforeEach, describe, expect, it } from "vitest";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { createProviderApiKey } from "../../src/db/provider-api-keys";
import { SessionIndexStore } from "../../src/db/session-index";
import { inheritProviderAuth } from "../../src/model-provider-accounts/inherited-provider-auth";
import { getSessionProviderAccount } from "../../src/model-provider-accounts/session-account";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { connectProviderApiKey } from "./connected-providers";
import { serviceFetch, sqlDatabase } from "./helpers";
import { insertCanonicalUser } from "./identity-seed-helpers";
import { getUserEnvVars } from "./session-do-access";

const BASE = "https://test.local";
const MODEL = "openai/gpt-5.5";
const KEYS_PATH = "/me/model-providers/openai/api-keys";

interface Actor {
  userId: string;
  role: BuiltInRoleKey;
}

const ALICE: Actor = { userId: "a11ce000000000000000000000000000", role: "member" };
const BOB: Actor = { userId: "b0b00000000000000000000000000000", role: "member" };
const ADMIN: Actor = { userId: "adad0000000000000000000000000000", role: "administrator" };

function db() {
  return sqlDatabase(env.DB);
}

function api(actor: Actor, path: string, method = "GET", body?: unknown): Promise<Response> {
  return serviceFetch(`${BASE}${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    as: actor,
  });
}

async function addKey(actor: Actor, value: string): Promise<string> {
  const response = await api(actor, KEYS_PATH, "POST", { fields: { OPENAI_API_KEY: value } });
  expect(response.status).toBe(201);
  return (await response.json<{ keyId: string }>()).keyId;
}

async function configuredProviders(actor: Actor, path: string): Promise<string[]> {
  const response = await api(actor, path);
  expect(response.status).toBe(200);
  const { providers } = await response.json<{ providers: ModelProviderConnectionStatus[] }>();
  return providers.filter((entry) => entry.apiKey?.configured).map((entry) => entry.id);
}

function createSession(actor: Actor, body: Record<string, unknown> = {}): Promise<Response> {
  return api(actor, "/sessions", "POST", { title: "Session", model: MODEL, ...body });
}

async function createdSessionId(actor: Actor): Promise<string> {
  const response = await createSession(actor);
  expect(response.status).toBe(201);
  return (await response.json<{ sessionId: string }>()).sessionId;
}

function sessionEnv(sessionId: string) {
  return getUserEnvVars(env.SESSION.get(env.SESSION.idFromName(sessionId)));
}

async function openAiAuth(sessionId: string) {
  const auth = await new SessionIndexStore(env.DB).getProviderAuth(sessionId);
  return auth.find((entry) => entry.provider === "openai");
}

function disallowUserProviders(): Promise<Response> {
  return api(ADMIN, "/model-provider-settings", "PUT", { userProvidersEnabled: false });
}

async function createDefaultAccount(
  id: string,
  owner: string | null,
  externalAccountId?: string
): Promise<void> {
  await new ModelProviderAccountStore(db(), owner).create({
    id,
    provider: "openai",
    displayName: owner ? "Personal" : "Workspace",
    externalAccountId,
    now: 10,
  });
  await new ProviderDefaultStore(db(), owner).set("openai", id, owner, 20);
}

describe("personal model providers", () => {
  beforeEach(async () => {
    await cleanD1TablesWithoutProviders();
    // Sign everyone in, so their rows exist before anything refers to them.
    for (const actor of [ALICE, BOB, ADMIN]) await api(actor, "/model-provider-settings");
  });

  it("are allowed until an administrator turns them off", async () => {
    const initial = await api(ALICE, "/model-provider-settings");
    expect(await initial.json()).toEqual({ userProvidersEnabled: true });

    const refused = await api(ALICE, "/model-provider-settings", "PUT", {
      userProvidersEnabled: false,
    });
    expect(refused.status).toBe(403);

    expect((await disallowUserProviders()).status).toBe(200);
    const after = await api(ALICE, "/model-provider-settings");
    expect(await after.json()).toEqual({ userProvidersEnabled: false });
  });

  it("are visible to and manageable by their owner only", async () => {
    const keyId = await addKey(ALICE, "sk-alice");

    expect(await configuredProviders(ALICE, "/me/model-providers")).toEqual(["openai"]);
    expect(await configuredProviders(BOB, "/me/model-providers")).toEqual([]);
    expect(await configuredProviders(ADMIN, "/model-providers")).toEqual([]);

    const renameByBob = await api(BOB, `${KEYS_PATH}/${keyId}`, "PATCH", { displayName: "Mine" });
    expect(renameByBob.status).toBe(404);
    expect((await api(BOB, `${KEYS_PATH}/${keyId}`, "DELETE")).status).toBe(404);
    const workspaceDelete = await api(ADMIN, `/model-providers/openai/api-keys/${keyId}`, "DELETE");
    expect(workspaceDelete.status).toBe(404);
    expect(await configuredProviders(ALICE, "/me/model-providers")).toEqual(["openai"]);
  });

  it("serve their owner's sessions and nobody else's", async () => {
    const keyId = await addKey(ALICE, "sk-alice");

    const aliceSession = await createdSessionId(ALICE);
    expect(await sessionEnv(aliceSession)).toMatchObject({ OPENAI_API_KEY: "sk-alice" });

    const bobSession = await createSession(BOB);
    expect(bobSession.status).toBe(400);
    expect(await bobSession.json()).toMatchObject({ code: "provider_not_connected" });

    await connectProviderApiKey("openai", { OPENAI_API_KEY: "sk-workspace" });
    const bobOnWorkspace = await createdSessionId(BOB);
    expect(await sessionEnv(bobOnWorkspace)).toMatchObject({ OPENAI_API_KEY: "sk-workspace" });
    expect(await sessionEnv(aliceSession)).toMatchObject({ OPENAI_API_KEY: "sk-alice" });

    const borrowed = await createSession(BOB, {
      providerSelections: { openai: { mode: "api_key", accountId: keyId } },
    });
    expect(borrowed.status).toBe(404);
  });

  it("put the owner's default subscription ahead of the workspace's", async () => {
    const workspaceId = "1".repeat(32);
    const aliceId = "2".repeat(32);
    await createDefaultAccount(workspaceId, null);
    await createDefaultAccount(aliceId, ALICE.userId);

    const aliceSession = await createdSessionId(ALICE);
    expect(await openAiAuth(aliceSession)).toMatchObject({
      providerAccountId: aliceId,
      selectionSource: "user_default",
    });
    const bobSession = await createdSessionId(BOB);
    expect(await openAiAuth(bobSession)).toMatchObject({
      providerAccountId: workspaceId,
      selectionSource: "installation_default",
    });

    const borrowed = await createSession(BOB, {
      providerSelections: { openai: { mode: "provider_account", accountId: aliceId } },
    });
    expect(borrowed.status).toBe(404);

    expect(await getSessionProviderAccount(db(), aliceSession, aliceId)).not.toBeNull();
    expect(await getSessionProviderAccount(db(), bobSession, aliceId)).toBeNull();
    expect((await disallowUserProviders()).status).toBe(200);
    expect(await getSessionProviderAccount(db(), aliceSession, aliceId)).toBeNull();
  });

  it("stop serving sessions when disallowed, and can still be listed and removed", async () => {
    await connectProviderApiKey("openai", { OPENAI_API_KEY: "sk-workspace" });
    const keyId = await addKey(ALICE, "sk-alice");
    const sessionId = await createdSessionId(ALICE);

    expect((await disallowUserProviders()).status).toBe(200);

    expect(await sessionEnv(sessionId)).toMatchObject({ OPENAI_API_KEY: "sk-workspace" });
    const added = await api(ALICE, KEYS_PATH, "POST", { fields: { OPENAI_API_KEY: "sk-new" } });
    expect(added.status).toBe(403);
    expect(await added.json()).toMatchObject({ code: "user_providers_disabled" });
    expect(await configuredProviders(ALICE, "/me/model-providers")).toEqual(["openai"]);
    expect((await api(ALICE, `${KEYS_PATH}/${keyId}`, "DELETE")).status).toBe(204);
  });

  it("let a default account be cleared and then archived while disallowed", async () => {
    const accountId = "2".repeat(32);
    await createDefaultAccount(accountId, ALICE.userId);
    expect((await disallowUserProviders()).status).toBe(200);
    const archive = () => api(ALICE, `/me/model-provider-accounts/${accountId}`, "DELETE");

    expect((await archive()).status).toBe(409);
    const cleared = await api(ALICE, "/me/model-provider-account-defaults/openai", "DELETE");
    expect(cleared.status).toBe(204);
    expect((await archive()).status).toBe(204);
  });

  it("make a model eligible for enabling without connecting it for anyone else", async () => {
    await addKey(ALICE, "sk-alice");
    const connections = async (actor: Actor) =>
      (await api(actor, "/model-preferences")).json<{
        providerConnections: { id: string }[];
        enablementProviderConnections?: { id: string }[];
      }>();

    const admin = await connections(ADMIN);
    expect(admin.providerConnections).toEqual([]);
    expect(admin.enablementProviderConnections).toEqual([
      expect.objectContaining({ id: "openai" }),
    ]);
    const alice = await connections(ALICE);
    expect(alice.providerConnections).toEqual([expect.objectContaining({ id: "openai" })]);
    const bob = await connections(BOB);
    expect(bob.providerConnections).toEqual([]);
    expect(bob.enablementProviderConnections).toBeUndefined();

    expect((await disallowUserProviders()).status).toBe(200);
    expect((await connections(ADMIN)).enablementProviderConnections).toEqual([]);
  });

  it("are not inherited by a child session belonging to another user", async () => {
    const keyId = await addKey(ALICE, "sk-alice");
    const parentAuth = [
      {
        provider: "openai" as const,
        authMode: "api_key" as const,
        apiKeyAccountId: keyId,
        selectionSource: "explicit",
      },
    ];

    const inherit = (userId: string) =>
      inheritProviderAuth(db(), parentAuth, {
        parentSessionId: "parent",
        parentUserId: ALICE.userId,
        userId,
        harness: "opencode",
      });

    expect(await inherit(ALICE.userId)).toEqual([
      { ...parentAuth[0], inheritedFromSessionId: "parent" },
    ]);
    expect(await inherit(BOB.userId)).toEqual([]);
  });

  it("give way to the child owner's default subscription in a child session", async () => {
    const workspaceId = "1".repeat(32);
    const aliceId = "2".repeat(32);
    const bobId = "3".repeat(32);
    await createDefaultAccount(workspaceId, null);
    await createDefaultAccount(aliceId, ALICE.userId);
    const parentAuth = [
      {
        provider: "openai" as const,
        authMode: "provider_account" as const,
        providerAccountId: aliceId,
        selectionSource: "user_default",
      },
    ];
    const inherit = () =>
      inheritProviderAuth(db(), parentAuth, {
        parentSessionId: "parent",
        parentUserId: ALICE.userId,
        userId: BOB.userId,
        harness: "opencode",
      });

    expect(await inherit()).toEqual([expect.objectContaining({ providerAccountId: workspaceId })]);

    await createDefaultAccount(bobId, BOB.userId);
    expect(await inherit()).toEqual([
      {
        provider: "openai",
        authMode: "provider_account",
        providerAccountId: bobId,
        selectionSource: "user_default",
      },
    ]);
  });

  it("resolve a child owner's defaults for providers the parent had no row for", async () => {
    const bobId = "3".repeat(32);
    await createDefaultAccount(bobId, BOB.userId);
    const inherit = (userId: string) =>
      inheritProviderAuth(db(), [], {
        parentSessionId: "parent",
        parentUserId: ALICE.userId,
        userId,
        harness: "opencode",
      });

    expect(await inherit(BOB.userId)).toEqual([
      expect.objectContaining({ providerAccountId: bobId, selectionSource: "user_default" }),
    ]);
    // The parent owner's own child follows the parent.
    await createDefaultAccount("2".repeat(32), ALICE.userId);
    expect(await inherit(ALICE.userId)).toEqual([]);
  });

  it.each([
    { sourceStatus: "active", targetStatus: "active", kept: "target" },
    { sourceStatus: "active", targetStatus: "reconnect_required", kept: "source" },
    { sourceStatus: "disabled", targetStatus: "active", kept: "target" },
    // Only the merged-in user has a default: it moves to the kept account, unless that is disabled.
    { sourceStatus: "active", targetStatus: "active", kept: "target", targetDefault: false },
    {
      sourceStatus: "reconnect_required",
      targetStatus: "disabled",
      kept: "target",
      targetDefault: false,
      defaultKept: false,
    },
  ])(
    "keep the $kept copy of one subscription in a merge ($sourceStatus into $targetStatus, target default: $targetDefault)",
    async ({ sourceStatus, targetStatus, kept, targetDefault = true, defaultKept = true }) => {
      const source = "50bce000000000000000000000000000";
      await insertCanonicalUser({ id: source, email: "alice@corp.example", displayName: "Alice" });
      const ids = { source: "4".repeat(32), target: "5".repeat(32) };
      await createDefaultAccount(ids.source, source, "acct-shared");
      await createDefaultAccount(ids.target, BOB.userId, "acct-shared");
      const sessions = [await createdSessionId(BOB), await createdSessionId(BOB)];
      if (!targetDefault) {
        await new ProviderDefaultStore(db(), BOB.userId).remove("openai");
      }
      await env.DB.prepare(
        "UPDATE session_model_provider_auth SET provider_account_id = ? WHERE session_id = ?"
      )
        .bind(ids.source, sessions[0])
        .run();
      for (const [owner, status] of [
        ["source", sourceStatus],
        ["target", targetStatus],
      ] as const) {
        if (status === "active") continue;
        if (status === "disabled") {
          // A default account cannot be disabled.
          await env.DB.prepare(
            "DELETE FROM model_provider_account_defaults WHERE provider_account_id = ?"
          )
            .bind(ids[owner])
            .run();
        }
        await env.DB.prepare("UPDATE model_provider_accounts SET status = ? WHERE id = ?")
          .bind(status, ids[owner])
          .run();
      }

      const merged = await api(ADMIN, "/members/merge", "POST", {
        sourceUserId: source,
        targetUserId: BOB.userId,
      });

      expect(merged.status).toBe(200);
      const keptId = ids[kept as keyof typeof ids];
      const live = await env.DB.prepare(
        `SELECT id, owner_user_id AS owner FROM model_provider_accounts WHERE archived_at IS NULL`
      ).all();
      expect(live.results).toEqual([{ id: keptId, owner: BOB.userId }]);
      for (const sessionId of sessions) {
        expect(await openAiAuth(sessionId)).toMatchObject({ providerAccountId: keptId });
      }
      const defaults = await new ProviderDefaultStore(db(), BOB.userId).list();
      expect(defaults.map((entry) => entry.providerAccountId)).toEqual(defaultKept ? [keptId] : []);
    }
  );

  it("follow their owner through a member merge", async () => {
    const source = "50bce000000000000000000000000000";
    await insertCanonicalUser({ id: source, email: "alice@corp.example", displayName: "Alice" });
    await createProviderApiKey(
      db(),
      env,
      "openai",
      { OPENAI_API_KEY: "sk-source" },
      { userId: source },
      undefined,
      source
    );

    await addKey(BOB, "sk-target");

    const merged = await api(ADMIN, "/members/merge", "POST", {
      sourceUserId: source,
      targetUserId: BOB.userId,
    });

    expect(merged.status).toBe(200);
    const keys = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM model_provider_accounts WHERE owner_user_id = ?"
    )
      .bind(BOB.userId)
      .first<{ n: number }>();
    expect(keys?.n).toBe(2);
    // The target's own default stands.
    const bobSession = await createdSessionId(BOB);
    expect(await sessionEnv(bobSession)).toMatchObject({ OPENAI_API_KEY: "sk-target" });
  });
});
