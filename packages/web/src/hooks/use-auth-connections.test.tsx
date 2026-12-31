// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { chooseAuthConnection } from "@/lib/auth-connections";
import { useAuthConnections } from "./use-auth-connections";

const MODEL = "openai/gpt-5.5";
const ACCOUNT_ID = "a".repeat(32);
const state = vi.hoisted(() => ({ ownKnown: true }));

vi.mock("@/hooks/use-provider-accounts", () => {
  const result = {
    accounts: [
      {
        id: "a".repeat(32),
        provider: "openai",
        displayName: "Team",
        status: "active",
        archivedAt: null,
      },
    ],
    defaults: [{ provider: "openai", providerAccountId: "a".repeat(32) }],
    defaultsKnown: true,
    accountsKnown: true,
    loading: false,
  };
  return { useProviderAccounts: () => result };
});

vi.mock("@/hooks/use-model-providers", () => {
  const providers = [
    {
      id: "openai",
      subscription: { connected: true, accounts: 1 },
      apiKey: { configured: false },
    },
  ];
  return { useModelProviders: () => ({ providers, loading: false }) };
});

vi.mock("@/hooks/use-personal-connections", () => ({
  usePersonalConnections: () => ({
    accounts: [],
    defaults: [],
    statuses: [],
    defaultsKnown: false,
    accountsKnown: false,
    connectionsKnown: state.ownKnown,
    loading: false,
  }),
}));

/** The pins left after choosing the workspace's subscription, which is its default. */
function pinsForWorkspaceChoice(includePersonal: boolean) {
  const { result } = renderHook(() =>
    useAuthConnections({ enabledModels: [MODEL], providerConnections: [], includePersonal })
  );
  const workspace = result.current.connections.find(
    (connection) => connection.selection?.accountId === ACCOUNT_ID
  )!;
  return chooseAuthConnection(
    { harness: "opencode", model: MODEL, reasoningEffort: "", providerSelections: {} },
    workspace,
    { connections: result.current.connections, enabledModelOptions: [] }
  ).providerSelections;
}

describe("useAuthConnections", () => {
  it("pins the workspace default while the user's own connections are unknown", () => {
    state.ownKnown = false;

    expect(pinsForWorkspaceChoice(true)).toEqual({
      openai: { mode: "provider_account", accountId: ACCOUNT_ID },
    });
    expect(pinsForWorkspaceChoice(false)).toEqual({});
  });

  it("follows the workspace default when the user has nothing of their own", () => {
    state.ownKnown = true;

    expect(pinsForWorkspaceChoice(true)).toEqual({});
  });
});
