// @vitest-environment jsdom

import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { useModelProviders } from "./use-model-providers";
import { usePersonalConnections } from "./use-personal-connections";
import { useProviderAccounts } from "./use-provider-accounts";

const auth = vi.hoisted(() => ({ userId: "", error: undefined as Error | undefined }));

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    authorization: auth.userId ? { userId: auth.userId } : null,
    loading: false,
    error: auth.error,
    hasPermission: () => false,
  }),
}));

vi.mock("@/lib/browser-api-fetch", () => ({ browserApiFetch: vi.fn() }));

function wrapper() {
  const cache = new Map();
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, shouldRetryOnError: false }}>
        {children}
      </SWRConfig>
    );
  };
}

const account = {
  id: "a".repeat(32),
  provider: "openai" as const,
  displayName: "Mine",
  externalAccountId: null,
  status: "active" as const,
  createdBy: null,
  updatedBy: null,
  lastVerifiedAt: null,
  lastUsedAt: null,
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
};

function respond({ allowed = true, accounts = 200 } = {}) {
  vi.mocked(browserApiFetch).mockImplementation(async (path) => {
    if (path === "/api/model-provider-settings") {
      return Response.json({ userProvidersEnabled: allowed });
    }
    if (path.startsWith("/api/model-provider-accounts?")) {
      return accounts === 200
        ? Response.json({ accounts: [account] })
        : Response.json({ error: "Unavailable" }, { status: accounts });
    }
    if (path.startsWith("/api/model-provider-account-defaults?")) {
      return Response.json({ defaults: [] });
    }
    return Response.json({ providers: [] });
  });
}

const render = () =>
  renderHook(() => usePersonalConnections({ enabled: true }), { wrapper: wrapper() });

describe("usePersonalConnections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.userId = "user-a";
    auth.error = undefined;
  });

  it("is loading until the workspace setting is known", async () => {
    respond();

    const { result } = render();

    expect(result.current).toMatchObject({ loading: true, connectionsKnown: false });
    await waitFor(() => expect(result.current.connectionsKnown).toBe(true));
    expect(result.current).toMatchObject({ loading: false, accounts: [account] });
  });

  it("knows there is nothing to use while personal providers are off", async () => {
    respond({ allowed: false });

    const { result } = render();

    await waitFor(() => expect(result.current.connectionsKnown).toBe(true));
    expect(result.current).toMatchObject({ loading: false, accounts: [] });
    expect(browserApiFetch).toHaveBeenCalledTimes(1);
  });

  it("does not take a failed read for having no connections", async () => {
    respond({ accounts: 503 });

    const { result } = render();

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.connectionsKnown).toBe(false);
  });

  it("reports a failed permissions lookup instead of an empty list", () => {
    auth.userId = "";
    auth.error = new Error("Authorization request failed (503)");

    const { result } = renderHook(
      () => ({
        accounts: useProviderAccounts({ scope: "personal" }),
        providers: useModelProviders({ scope: "personal" }),
      }),
      { wrapper: wrapper() }
    );

    expect(result.current.accounts.error).toBe(auth.error);
    expect(result.current.providers.error).toBe(auth.error);
    expect(browserApiFetch).not.toHaveBeenCalled();
  });

  it("never shows one user the connections cached for another", async () => {
    respond();
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.accounts).toEqual([account]));

    vi.mocked(browserApiFetch).mockImplementation(() => new Promise(() => undefined));
    auth.userId = "user-b";
    rerender();

    expect(result.current.accounts).toEqual([]);
  });
});
