import { describe, expect, it } from "vitest";
import type {
  ModelProviderConnectionStatus,
  ProviderConnection,
} from "@open-inspect/shared/model-providers";
import type {
  ModelProviderAccount,
  ModelProviderAccountDefault,
} from "@open-inspect/shared/types/provider-accounts";
import type { ModelCategory } from "@open-inspect/shared/models";
import {
  authProviderOf,
  chooseAgentHarness,
  chooseAgentModel,
  chooseAuthConnection,
  clearAuthConnection,
  currentAuthConnection,
  listAuthConnections,
  resolveAgentConfig,
  type AgentConfigContext,
  type AgentSelection,
  type AuthConnection,
  type AuthConnectionSources,
} from "./auth-connections";

const SONNET = "anthropic/claude-sonnet-4-6";
const OPUS = "anthropic/claude-opus-4-8";
const GPT = "openai/gpt-5.6-sol";
const ENABLED = [SONNET, OPUS, GPT];

const OPTIONS: ModelCategory[] = [
  {
    category: "Anthropic",
    models: [
      { id: SONNET, name: "Claude Sonnet", description: "" },
      { id: OPUS, name: "Claude Opus", description: "" },
    ],
  },
  { category: "OpenAI", models: [{ id: GPT, name: "GPT 5.4", description: "" }] },
];

const ACCOUNT_ID = "a".repeat(32);
const KEY_ID = "1".repeat(32);
const OTHER_KEY_ID = "2".repeat(32);

function account(provider: "anthropic" | "openai" | "google", id = ACCOUNT_ID, name = "Work") {
  return {
    id,
    provider,
    displayName: name,
    externalAccountId: null,
    status: "active",
    createdBy: null,
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  } satisfies ModelProviderAccount;
}

function keyed(
  id: ModelProviderConnectionStatus["id"],
  keys: Array<{ id: string; displayName: string; isDefault: boolean }> | "unlisted"
): ModelProviderConnectionStatus {
  return {
    id,
    subscription: null,
    apiKey:
      keys === "unlisted"
        ? { configured: true }
        : { configured: true, keys: keys.map((key) => ({ ...key, fields: {} })) },
  };
}

function sources(overrides: Partial<AuthConnectionSources> = {}): AuthConnectionSources {
  return {
    enabledModels: ENABLED,
    providerStatuses: [keyed("anthropic", "unlisted"), keyed("openai", "unlisted")],
    accounts: [],
    defaults: [],
    defaultsKnown: true,
    providerConnections: undefined,
    ...overrides,
  };
}

function ids(connections: readonly AuthConnection[]) {
  return connections.map((connection) => connection.id);
}

describe("listAuthConnections", () => {
  it("offers each provider's API key and subscription accounts, with the harnesses that can use them", () => {
    const connections = listAuthConnections(
      sources({ accounts: [account("anthropic")], defaults: [] })
    );

    expect(connections.map((c) => [c.provider, c.mode, c.harnesses])).toEqual([
      ["openai", "api_key", ["opencode", "codex"]],
      ["anthropic", "api_key", ["opencode", "claude"]],
      ["anthropic", "provider_account", ["claude"]],
    ]);
  });

  describe("for a provider each person signs in to", () => {
    const GEMINI = "google/gemini-4-neon";
    const google = (overrides: Partial<AuthConnectionSources> = {}) =>
      listAuthConnections(
        sources({
          enabledModels: [GEMINI],
          providerStatuses: [
            { id: "google", subscription: { connected: true, accounts: 0 }, apiKey: null },
          ],
          ...overrides,
        })
      ).map(({ label, selection, isDefault, harnesses }) => ({
        label,
        selection,
        isDefault,
        harnesses,
      }));
    const signIn = {
      label: "Sign in during the session",
      selection: undefined,
      isDefault: true,
      harnesses: ["antigravity"],
    };
    const saved = {
      label: "Google AI",
      selection: { mode: "provider_account", accountId: ACCOUNT_ID },
      isDefault: false,
      harnesses: ["antigravity"],
    };
    const savedDefault = {
      provider: "google" as const,
      providerAccountId: ACCOUNT_ID,
      defaultApiKeyAccountId: null,
      createdBy: null,
      updatedBy: null,
      createdAt: 1,
      updatedAt: 1,
    };

    it("offers signing in during the session until there is a default account", () => {
      expect(google()).toEqual([signIn]);
      expect(google({ accounts: [account("google")] })).toEqual([signIn, saved]);
      expect(google({ accounts: [account("google")], defaults: [savedDefault] })).toEqual([
        { ...saved, isDefault: true },
      ]);
    });

    it("offers signing in when the default account can no longer be used", () => {
      const other = "b".repeat(32);
      const disabled = { ...account("google"), status: "disabled" as const };
      expect(google({ accounts: [disabled], defaults: [savedDefault] })).toEqual([signIn]);
      expect(
        google({ accounts: [disabled, account("google", other)], defaults: [savedDefault] })
      ).toEqual([signIn, { ...saved, selection: { mode: "provider_account", accountId: other } }]);
    });

    it("offers an automation only saved accounts, since nobody is there to sign in", () => {
      expect(google({ unattended: true })).toEqual([]);
      expect(google({ unattended: true, accounts: [account("google")] })).toEqual([saved]);
    });

    it("offers a configuration everyone uses no account of one person", () => {
      const everyone = {
        label: "Each person's own account",
        selection: undefined,
        isDefault: true,
        harnesses: ["antigravity"],
      };
      for (const accounts of [[], [account("google")]]) {
        expect(google({ unattended: true, forEveryone: true, accounts })).toEqual([everyone]);
      }
      expect(
        google({
          unattended: true,
          forEveryone: true,
          accounts: [account("google")],
          defaults: [savedDefault],
        })
      ).toEqual([everyone]);
    });
  });

  it("lists only providers with an enabled model", () => {
    const connections = listAuthConnections(sources({ enabledModels: [GPT] }));
    expect(new Set(connections.map((c) => c.provider))).toEqual(new Set(["openai"]));
  });

  it("names each key when a provider has several, and marks the default", () => {
    const connections = listAuthConnections(
      sources({
        providerStatuses: [
          keyed("anthropic", [
            { id: KEY_ID, displayName: "Prod", isDefault: true },
            { id: OTHER_KEY_ID, displayName: "Staging", isDefault: false },
          ]),
        ],
      })
    );
    const anthropic = connections.filter((c) => c.provider === "anthropic");
    expect(anthropic.map((c) => [c.label, c.isDefault, c.selection])).toEqual([
      ["Prod", true, { mode: "api_key", accountId: KEY_ID }],
      ["Staging", false, { mode: "api_key", accountId: OTHER_KEY_ID }],
    ]);
  });

  it("marks the default connection the provider reports, over its default key", () => {
    const defaults: ModelProviderAccountDefault[] = [
      {
        provider: "anthropic",
        providerAccountId: ACCOUNT_ID,
        defaultApiKeyAccountId: null,
        createdBy: null,
        updatedBy: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const connections = listAuthConnections(
      sources({ accounts: [account("anthropic")], defaults })
    );
    expect(
      connections.filter((c) => c.provider === "anthropic").map((c) => [c.mode, c.isDefault])
    ).toEqual([
      ["api_key", false],
      ["provider_account", true],
    ]);
  });

  describe("a legacy default that runs unattended sessions on the API key", () => {
    const legacy: ModelProviderAccountDefault = {
      provider: "anthropic",
      providerAccountId: ACCOUNT_ID,
      defaultApiKeyAccountId: null,
      unattendedUsesApiKey: true,
      createdBy: null,
      updatedBy: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const anthropicOf = (overrides: Partial<AuthConnectionSources>) =>
      listAuthConnections(
        sources({ accounts: [account("anthropic")], defaults: [legacy], ...overrides })
      ).filter((c) => c.provider === "anthropic");

    it("is the API key where sessions are unattended, so choosing the subscription pins it", () => {
      const connections = anthropicOf({ unattended: true });
      expect(connections.map((c) => [c.mode, c.isDefault])).toEqual([
        ["api_key", true],
        ["provider_account", false],
      ]);
      const next = chooseAuthConnection(selection({ harness: "claude" }), connections[1], {
        connections,
        enabledModelOptions: OPTIONS,
      });
      expect(next.providerSelections).toEqual({
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      });
    });

    it("stays the subscription where a person starts the session", () => {
      expect(anthropicOf({}).map((c) => [c.mode, c.isDefault])).toEqual([
        ["api_key", false],
        ["provider_account", true],
      ]);
    });

    it("shows a disconnected default when no API key is stored and keeps the subscription selectable", () => {
      const connections = anthropicOf({
        unattended: true,
        providerStatuses: [{ id: "anthropic", subscription: null, apiKey: { configured: false } }],
      });
      expect(connections.map((c) => [c.mode, c.isDefault, c.connected])).toEqual([
        ["default", true, false],
        ["provider_account", false, true],
      ]);
      expect(currentAuthConnection("anthropic", "claude", undefined, connections)?.mode).toBe(
        "default"
      );
    });
  });

  it("offers a follow-the-default connection when the provider default cannot be read", () => {
    const connections = listAuthConnections(
      sources({ accounts: [account("anthropic")], defaultsKnown: false })
    );
    const anthropic = connections.filter((c) => c.provider === "anthropic");
    expect(anthropic.map((c) => [c.label, c.isDefault])).toEqual([
      ["Default connection", true],
      ["API key", false],
      ["Claude", false],
    ]);
    expect(anthropic[0].harnesses).toEqual(["opencode", "claude"]);
  });

  it("offers each provider once, as its default connection, while nothing is known", () => {
    const connections = listAuthConnections(sources({ providerStatuses: [] }));
    expect(ids(connections)).toEqual(["openai|default", "anthropic|default"]);
  });

  it("falls back to what everyone can see of the connections when details are unreadable", () => {
    const providerConnections: ProviderConnection[] = [
      { id: "anthropic", apiKey: false, subscription: true },
      { id: "openai", apiKey: true, subscription: false },
    ];
    const connections = listAuthConnections(
      sources({ providerStatuses: [], providerConnections, defaultsKnown: false })
    );
    expect(connections.map((c) => [c.provider, c.mode, c.selection])).toEqual([
      ["openai", "default", undefined],
      ["openai", "api_key", { mode: "api_key" }],
      ["anthropic", "default", undefined],
    ]);
    // The subscription cannot be pinned without its account, so the default connection stands for it.
    expect(connections.find((c) => c.id === "anthropic|default")?.harnesses).toEqual(["claude"]);
  });

  it("keeps a connected subscription reachable through the default when only the accounts are unreadable", () => {
    const connections = listAuthConnections(
      sources({
        enabledModels: [SONNET],
        providerStatuses: [
          {
            id: "anthropic",
            subscription: { connected: true, accounts: 1 },
            apiKey: { configured: false },
          },
        ],
        defaultsKnown: true,
        accountsKnown: false,
      })
    );
    expect(connections.map((c) => [c.id, c.harnesses])).toEqual([
      ["anthropic|default", ["claude"]],
    ]);
  });

  it("offers only the default key of a provider that cannot pin one", () => {
    const key = (id: string, isDefault: boolean) => ({
      id,
      displayName: id,
      isDefault,
      fields: {},
    });
    const connections = listAuthConnections(
      sources({
        enabledModels: ["deepseek/deepseek-flash"],
        providerStatuses: [
          {
            id: "deepseek",
            subscription: null,
            apiKey: {
              configured: true,
              keys: [key("a".repeat(32), false), key("b".repeat(32), true)],
            },
          },
        ],
      })
    );
    expect(ids(connections)).toEqual([`deepseek|key|${"b".repeat(32)}`]);
  });

  it("drops a connection no harness can use for an enabled model", () => {
    // Codex is the only harness for the keyless... here, an OpenAI-only enabled set has no
    // Claude Agent, so an Anthropic subscription (Claude Agent only) is not offered at all.
    const connections = listAuthConnections(
      sources({ enabledModels: [GPT], accounts: [account("anthropic")] })
    );
    expect(connections.some((c) => c.provider === "anthropic")).toBe(false);
  });
});

describe("authProviderOf", () => {
  it("is the model's provider, else the provider a pin names that the harness runs", () => {
    expect(authProviderOf(GPT, "opencode", {})).toBe("openai");
    expect(authProviderOf("", "opencode", {})).toBeUndefined();
    expect(authProviderOf("", "codex", { openai: { mode: "api_key" } })).toBe("openai");
    // Claude Agent does not run OpenAI, so that pin says nothing about its provider.
    expect(authProviderOf("", "claude", { openai: { mode: "api_key" } })).toBeUndefined();
    expect(
      authProviderOf("", "opencode", { openai: { mode: "api_key" } }, ["openai"])
    ).toBeUndefined();
  });
});

const connections = listAuthConnections(
  sources({
    providerStatuses: [
      keyed("anthropic", [
        { id: KEY_ID, displayName: "Prod", isDefault: true },
        { id: OTHER_KEY_ID, displayName: "Staging", isDefault: false },
      ]),
      keyed("openai", "unlisted"),
    ],
    accounts: [account("anthropic")],
  })
);
const context: AgentConfigContext = { connections, enabledModelOptions: OPTIONS };
const byId = (id: string) => connections.find((c) => c.id === id)!;

function selection(overrides: Partial<AgentSelection> = {}): AgentSelection {
  return {
    harness: "opencode",
    model: SONNET,
    reasoningEffort: "",
    providerSelections: {},
    ...overrides,
  };
}

describe("currentAuthConnection", () => {
  it("is the pinned connection, an API key pin without a key following the default key", () => {
    expect(
      currentAuthConnection(
        "anthropic",
        "claude",
        { mode: "provider_account", accountId: ACCOUNT_ID },
        connections
      )?.mode
    ).toBe("provider_account");
    expect(
      currentAuthConnection("anthropic", "opencode", { mode: "api_key" }, connections)?.label
    ).toBe("Prod");
    expect(
      currentAuthConnection(
        "anthropic",
        "opencode",
        { mode: "api_key", accountId: "f".repeat(32) },
        connections
      )
    ).toBeUndefined();
  });

  it("follows the default the harness can use, else the default API key", () => {
    expect(currentAuthConnection("anthropic", "claude", undefined, connections)?.label).toBe(
      "Prod"
    );
    expect(currentAuthConnection("openai", "codex", undefined, connections)?.mode).toBe("api_key");
  });
});

describe("resolveAgentConfig", () => {
  it("offers only the provider's models and the harnesses the connection can use", () => {
    const view = resolveAgentConfig(selection(), context);
    expect(view.provider).toBe("anthropic");
    expect(view.connection?.label).toBe("Prod");
    expect(view.harnessOptions).toEqual(["opencode", "claude"]);
    expect(view.modelOptions.map((group) => group.category)).toEqual(["Anthropic"]);
  });

  it("offers every harness and runnable model while no provider is chosen", () => {
    const view = resolveAgentConfig(selection({ model: "" }), context);
    expect(view.provider).toBeUndefined();
    expect(view.harnessOptions).toEqual(["opencode", "claude", "codex", "antigravity"]);
    expect(view.modelOptions.map((group) => group.category)).toEqual(["Anthropic", "OpenAI"]);
  });

  it("keeps a saved choice that is no longer connected visible as a disabled placeholder", () => {
    const view = resolveAgentConfig(
      selection({
        harness: "claude",
        providerSelections: { anthropic: { mode: "provider_account", accountId: "f".repeat(32) } },
      }),
      context
    );
    expect(view.connection).toMatchObject({ label: "Unavailable connection", connected: false });
    expect(view.connections).toContain(view.connection);
    expect(view.harnessOptions).toContain("claude");

    const unconnected = resolveAgentConfig(selection({ model: GPT }), {
      ...context,
      connections: connections.filter((c) => c.provider !== "openai"),
    });
    expect(unconnected.connection).toMatchObject({ label: "Not connected", connected: false });
  });

  it("offers only models of connected providers once the provider is chosen too", () => {
    const view = resolveAgentConfig(selection({ model: SONNET }), {
      ...context,
      providerConnections: [{ id: "openai", apiKey: true, subscription: false }],
    });
    expect(view.provider).toBe("anthropic");
    expect(view.modelOptions).toEqual([]);
  });

  it("still moves to a model of a connection just offered while the coarse connections lag", () => {
    const next = chooseAuthConnection(selection({ model: SONNET }), byId("openai|key"), {
      ...context,
      providerConnections: [{ id: "anthropic", apiKey: true, subscription: false }],
    });
    expect(next.model).toBe(GPT);
  });

  it("keeps a saved harness the connection cannot serve selectable rather than blank", () => {
    const view = resolveAgentConfig(selection({ harness: "codex", model: SONNET }), context);
    expect(view.harnessOptions).toEqual(["opencode", "claude", "codex"]);
  });

  it("falls back to the inherited harness while its own is unset", () => {
    const view = resolveAgentConfig(selection({ harness: undefined }), {
      ...context,
      inheritedHarness: "claude",
    });
    expect(view.harness).toBe("claude");
  });
});

describe("chooseAuthConnection", () => {
  it("moves to a connection of another provider: its first model, its first harness", () => {
    const next = chooseAuthConnection(selection(), byId("openai|key"), context);
    // The OpenAI key is the provider's default, so it is followed, not pinned.
    expect(next).toEqual({
      harness: "opencode",
      model: GPT,
      reasoningEffort: "",
      providerSelections: {},
    });
  });

  it("changes the harness only when the connection cannot serve it", () => {
    const next = chooseAuthConnection(
      selection({ harness: "opencode" }),
      byId(`anthropic|account|${ACCOUNT_ID}`),
      context
    );
    expect(next.harness).toBe("claude");
    expect(next.model).toBe(SONNET);
    expect(next.providerSelections).toEqual({
      anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
    });
    expect(
      chooseAuthConnection(selection({ harness: "codex", model: GPT }), byId("openai|key"), context)
        .harness
    ).toBe("codex");
  });

  it("keeps the model and effort when they still fit, and drops an effort that does not", () => {
    const kept = chooseAuthConnection(
      selection({ model: OPUS, reasoningEffort: "high" }),
      byId(`anthropic|key|${OTHER_KEY_ID}`),
      context
    );
    expect(kept.model).toBe(OPUS);
    expect(kept.reasoningEffort).toBe("high");

    const dropped = chooseAuthConnection(
      selection({ harness: "codex", model: GPT, reasoningEffort: "bogus" }),
      byId(`anthropic|key|${OTHER_KEY_ID}`),
      context
    );
    expect(dropped).toMatchObject({ harness: "opencode", model: SONNET, reasoningEffort: "" });
  });

  it("follows the default rather than pinning it, and drops other providers' pins", () => {
    const next = chooseAuthConnection(
      selection({
        providerSelections: { openai: { mode: "api_key" } },
      }),
      byId(`anthropic|key|${KEY_ID}`),
      context
    );
    expect(next.providerSelections).toEqual({});
  });

  it("keeps other providers' pins with keepOtherPins, replacing only the chosen provider's", () => {
    const openai = { mode: "api_key" as const, accountId: OTHER_KEY_ID };
    const next = chooseAuthConnection(
      selection({
        providerSelections: { openai, anthropic: { mode: "api_key", accountId: OTHER_KEY_ID } },
      }),
      byId(`anthropic|key|${KEY_ID}`),
      { ...context, keepOtherPins: true }
    );
    expect(next.providerSelections).toEqual({ openai });
  });

  it("keeps the pins named in keepPinsFor while the harness does not run their provider", () => {
    const codex = selection({
      harness: "codex",
      model: GPT,
      providerSelections: { anthropic: { mode: "api_key" } },
    });
    const kept = chooseAuthConnection(codex, byId("openai|key"), {
      ...context,
      keepPinsFor: ["anthropic"],
    });
    expect(kept.providerSelections).toEqual({ anthropic: { mode: "api_key" } });

    // On OpenCode the provider is the configuration's own, so the pin would become a session pin.
    // A session on another provider keeps the pin whatever the harness runs.
    const other = chooseAuthConnection(
      selection({ providerSelections: { anthropic: { mode: "api_key" } } }),
      byId("openai|key"),
      { ...context, keepPinsFor: ["anthropic"] }
    );
    expect(other.providerSelections).toEqual({ anthropic: { mode: "api_key" } });

    const opencode = chooseAuthConnection(codex, byId(`anthropic|key|${OTHER_KEY_ID}`), {
      ...context,
      keepPinsFor: ["anthropic"],
    });
    expect(opencode.providerSelections).toEqual({
      anthropic: { mode: "api_key", accountId: OTHER_KEY_ID },
    });
    expect(
      clearAuthConnection(codex, {
        ...context,
        keepPinsFor: ["anthropic"],
        inheritedHarness: "opencode",
      }).providerSelections
    ).toEqual({});
  });

  it("leaves an inherited harness inherited while the connection can serve it", () => {
    const next = chooseAuthConnection(selection({ harness: undefined }), byId("openai|key"), {
      ...context,
      inheritedHarness: "codex",
    });
    expect(next.harness).toBeUndefined();
  });
});

describe("chooseAgentHarness", () => {
  it("keeps the model when the harness runs it, else the provider's first model", () => {
    expect(chooseAgentHarness(selection(), "claude", context).model).toBe(SONNET);
    const openai = selection({ model: GPT });
    expect(chooseAgentHarness(openai, "codex", context).model).toBe(GPT);
  });

  it("drops a pin the new harness cannot honour", () => {
    const next = chooseAgentHarness(
      selection({
        harness: "claude",
        providerSelections: { anthropic: { mode: "provider_account", accountId: ACCOUNT_ID } },
      }),
      "opencode",
      context
    );
    expect(next.providerSelections).toEqual({});
  });

  it("keeps a model unset while it is unset", () => {
    expect(chooseAgentHarness(selection({ model: "" }), "claude", context).model).toBe("");
  });
});

describe("chooseAgentModel and clearAuthConnection", () => {
  it("keeps the effort the model supports and drops the one it does not", () => {
    const next = chooseAgentModel(selection({ reasoningEffort: "bogus" }), OPUS, context);
    expect(next).toMatchObject({ model: OPUS, reasoningEffort: "" });
  });

  it("clears the model, effort and pins, except those kept for something else", () => {
    const next = clearAuthConnection(
      selection({
        reasoningEffort: "high",
        providerSelections: { anthropic: { mode: "api_key" }, openai: { mode: "api_key" } },
      }),
      { ...context, keepPinsFor: ["openai"], inheritedHarness: "claude" }
    );
    expect(next).toEqual({
      harness: "opencode",
      model: "",
      reasoningEffort: "",
      providerSelections: { openai: { mode: "api_key" } },
    });
  });
});
