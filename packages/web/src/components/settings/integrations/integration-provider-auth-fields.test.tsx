// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import {
  ClassificationProviderAuthField,
  classificationOnlyPinProvider,
  providerSelectionsForHarness,
  savedProviderSelections,
} from "./integration-provider-auth-fields";

expect.extend(matchers);

const { state } = vi.hoisted(() => ({
  state: {
    providers: [] as ModelProviderConnectionStatus[],
    accounts: [] as ModelProviderAccount[],
    canReadAccounts: true,
    defaultsKnown: true,
  },
}));

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      permission === "provider_accounts.read" ? state.canReadAccounts : true,
  }),
}));

vi.mock("@/hooks/use-model-providers", () => ({
  useModelProviders: () => ({ providers: state.providers, loading: false }),
}));
vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({
    accounts: state.accounts,
    defaults: [],
    defaultsKnown: state.defaultsKnown,
    loading: false,
  }),
}));

afterEach(() => {
  cleanup();
  state.providers = [];
  state.accounts = [];
  state.canReadAccounts = true;
  state.defaultsKnown = true;
});

const KEY_ID = "1".repeat(32);
const ACCOUNT_ID = "a".repeat(32);

function status(
  id: ModelProviderConnectionStatus["id"],
  keyConfigured: boolean
): ModelProviderConnectionStatus {
  return {
    id,
    subscription: null,
    apiKey: keyConfigured
      ? {
          configured: true,
          keys: [{ id: KEY_ID, displayName: "Prod", isDefault: true, fields: {} }],
        }
      : { configured: false },
  };
}

describe("savedProviderSelections", () => {
  it("omits an empty selection", () => {
    expect(savedProviderSelections("opencode", {})).toBeUndefined();
    expect(savedProviderSelections("opencode", { anthropic: { mode: "api_key" } })).toEqual({
      anthropic: { mode: "api_key" },
    });
  });

  it("drops pins for providers the harness does not run", () => {
    const pins = {
      openai: { mode: "provider_account" as const, accountId: ACCOUNT_ID },
      anthropic: { mode: "api_key" as const },
    };
    expect(savedProviderSelections("claude", pins)).toEqual({ anthropic: { mode: "api_key" } });
    expect(savedProviderSelections("codex", { anthropic: { mode: "api_key" } })).toBeUndefined();
    expect(savedProviderSelections("opencode", pins)).toEqual(pins);
  });
});

describe("providerSelectionsForHarness", () => {
  it("keeps an empty override as {} so a repository still overrides with no pins", () => {
    expect(providerSelectionsForHarness("codex", { anthropic: { mode: "api_key" } })).toEqual({});
  });
});

describe("classification pins", () => {
  const HAIKU = "anthropic/claude-haiku-4-5";

  it("names the classification provider only when the harness does not run it", () => {
    expect(classificationOnlyPinProvider("codex", HAIKU)).toBe("anthropic");
    expect(classificationOnlyPinProvider("opencode", HAIKU)).toBeUndefined();
    expect(classificationOnlyPinProvider("claude", "openai/gpt-5.4")).toBe("openai");
    expect(classificationOnlyPinProvider("codex", "noop/default")).toBeUndefined();
    expect(classificationOnlyPinProvider("codex", undefined)).toBeUndefined();
    expect(classificationOnlyPinProvider("codex", "not-a-model")).toBeUndefined();
  });

  it("names the classification provider when a retired session model uses another one", () => {
    expect(classificationOnlyPinProvider("opencode", HAIKU, "openai/gpt-5.3-codex")).toBe(
      "anthropic"
    );
  });

  it("keeps an API-key pin for the classification provider and drops a subscription pin", () => {
    expect(
      providerSelectionsForHarness(
        "codex",
        { anthropic: { mode: "api_key", accountId: KEY_ID } },
        HAIKU
      )
    ).toEqual({ anthropic: { mode: "api_key", accountId: KEY_ID } });
    expect(savedProviderSelections("codex", { anthropic: { mode: "api_key" } }, HAIKU)).toEqual({
      anthropic: { mode: "api_key" },
    });
    expect(
      savedProviderSelections(
        "codex",
        { anthropic: { mode: "provider_account", accountId: ACCOUNT_ID } },
        HAIKU
      )
    ).toBeUndefined();
    // A pin for a provider that is neither run by the harness nor the classifier's is dropped.
    expect(
      savedProviderSelections("claude", { openai: { mode: "api_key" } }, HAIKU)
    ).toBeUndefined();
  });

  it("offers Default and the API keys of the classification provider, labelled for classification", () => {
    state.providers = [status("anthropic", true)];
    const onChange = vi.fn();
    render(
      <ClassificationProviderAuthField
        harness="codex"
        value={{}}
        classificationModel={HAIKU}
        onChange={onChange}
      />
    );

    const picker = screen.getByRole("combobox", { name: "Anthropic authentication" });
    expect(screen.getByText(/Used for classification only/)).toBeVisible();
    fireEvent.click(picker);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Prod · Default",
    ]);
  });

  it("keeps the picker to API keys when the session runs another provider on a harness that also runs this one", () => {
    state.providers = [status("openai", true)];
    state.accounts = [
      {
        id: ACCOUNT_ID,
        provider: "openai",
        displayName: "Team ChatGPT",
        externalAccountId: null,
        status: "active",
        createdBy: null,
        updatedBy: null,
        lastVerifiedAt: null,
        lastUsedAt: null,
        createdAt: 1,
        updatedAt: 1,
        archivedAt: null,
      },
    ];
    render(
      <ClassificationProviderAuthField
        harness="opencode"
        value={{}}
        classificationModel="openai/gpt-5.6-sol"
        sessionModel="anthropic/claude-sonnet-4-6"
        onChange={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("combobox", { name: "OpenAI authentication" }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Prod · Default",
    ]);
  });

  it("shows no classification picker when the harness runs the provider", () => {
    state.providers = [status("anthropic", true)];
    render(
      <ClassificationProviderAuthField
        harness="opencode"
        value={{}}
        classificationModel={HAIKU}
        onChange={vi.fn()}
      />
    );
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText(/Used for classification only/)).toBeNull();
  });
});
