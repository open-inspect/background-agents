import {
  DEFAULT_HARNESS,
  HARNESS_IDS,
  getHarnessesForProvider,
  getHarnessesForProviderAuth,
  harnessSupportsModel,
  isProviderConnectedForHarness,
  isValidHarnessReasoningEffort,
  reconcileProviderSelectionsForHarness,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  MODEL_PROVIDERS,
  formatSecretFingerprint,
  getModelProvider,
  type ModelProviderApiKeyStatus,
  type ModelProviderConnectionStatus,
  type ModelProviderId,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import { DEFAULT_MODEL, getModelProviderId, type ModelCategory } from "@open-inspect/shared/models";
import {
  SUBSCRIPTION_PROVIDER_IDS,
  isPersonalProvider,
  type ModelProviderAccount,
  type ModelProviderAccountDefault,
  type ModelProviderSelections,
  type ProviderAuthMode,
  type ProviderAuthSelection,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { SIGN_IN_LABEL, credentialLabel, subscriptionLabel } from "@/lib/credential-copy";

/**
 * One way to authenticate a provider: an API key, a subscription account, or (when the individual
 * connections cannot be read) the provider's default connection. Choosing one is the first step of
 * configuring an agent: it decides the provider, the harnesses that can use the connection, and so
 * the models and reasoning efforts on offer.
 */
export interface AuthConnection {
  id: string;
  provider: ModelProviderId;
  providerName: string;
  /** What the connection is, without the provider: "API key", "ChatGPT · Work". */
  label: string;
  /** "default" when the connection is the provider's default and its kind is not known. */
  mode: ProviderAuthMode | "default";
  /** The pin that selects it; undefined when it cannot be pinned. */
  selection: ProviderAuthSelection | undefined;
  /** The connection the provider uses when nothing is pinned. */
  isDefault: boolean;
  /** The provider's default API key, used when the default connection cannot serve a harness. */
  isDefaultKey: boolean;
  /** Harnesses that can use the connection and run an enabled model of the provider. */
  harnesses: HarnessId[];
  /** False for a placeholder standing in for a saved choice that is no longer connected. */
  connected: boolean;
}

export interface AuthConnectionSources {
  enabledModels: readonly string[];
  /** GET /model-providers statuses; empty while unknown. */
  providerStatuses: readonly ModelProviderConnectionStatus[];
  accounts: readonly ModelProviderAccount[];
  defaults: readonly ModelProviderAccountDefault[];
  /** False when the provider defaults could not be read. */
  defaultsKnown: boolean;
  /** False when the subscription accounts could not be read; defaults to `defaultsKnown`. */
  accountsKnown?: boolean;
  /** How each provider is connected, for everyone; undefined while unknown. */
  providerConnections: readonly ProviderConnection[] | undefined;
  /** Whether the configuration is for unattended sessions (automations and integrations). */
  unattended?: boolean;
  /** Whether everyone's sessions use the configuration (integrations), not one person's. */
  forEveryone?: boolean;
}

/** How one stored API key is named: its display name plus its fingerprint, when it has one. */
export function apiKeyLabel(
  provider: string,
  key: Pick<ModelProviderApiKeyStatus, "displayName" | "fields">
): string {
  const fingerprint = getModelProvider(provider)
    ?.apiKey?.fields.map((field) => formatSecretFingerprint(key.fields[field.name]))
    .find(Boolean);
  const name = key.displayName || credentialLabel(provider);
  return fingerprint ? `${name} (${fingerprint})` : name;
}

export function isSubscriptionProviderId(provider: string): provider is SubscriptionProviderId {
  return (SUBSCRIPTION_PROVIDER_IDS as readonly string[]).includes(provider);
}

function providerNameOf(provider: ModelProviderId): string {
  return getModelProvider(provider)?.displayName ?? provider;
}

function harnessesRunning(
  provider: ModelProviderId,
  candidates: readonly HarnessId[],
  enabledModels: readonly string[]
): HarnessId[] {
  const models = enabledModels.filter((model) => getModelProviderId(model) === provider);
  return HARNESS_IDS.filter(
    (harness) =>
      candidates.includes(harness) && models.some((model) => harnessSupportsModel(harness, model))
  );
}

/**
 * Every connection a person can authenticate with, in catalog order of provider. Only providers
 * with an enabled model are listed. While connection status is unknown nothing is known to be
 * missing, so each provider is offered once, as its default connection.
 */
export function listAuthConnections(sources: AuthConnectionSources): AuthConnection[] {
  const {
    enabledModels,
    providerStatuses,
    accounts,
    defaults,
    defaultsKnown,
    providerConnections,
  } = sources;
  const accountsKnown = sources.accountsKnown ?? defaultsKnown;
  const statusesKnown = providerStatuses.length > 0;
  const connections: AuthConnection[] = [];

  for (const definition of MODEL_PROVIDERS) {
    const provider: ModelProviderId = definition.id;
    if (!enabledModels.some((model) => getModelProviderId(model) === provider)) continue;
    const providerName = providerNameOf(provider);
    const groupStart = connections.length;
    const pinnable = isSubscriptionProviderId(provider);
    const status = providerStatuses.find((entry) => entry.id === provider);
    const coarse = providerConnections?.find((entry) => entry.id === provider);
    const providerDefault = defaults.find((entry) => entry.provider === provider);
    // A legacy default runs unattended sessions on the API key, so the subscription it names is
    // not what they follow: choosing that subscription has to pin it.
    const followsApiKey = Boolean(sources.unattended && providerDefault?.unattendedUsesApiKey);
    const add = (
      connection: Omit<AuthConnection, "provider" | "providerName" | "harnesses" | "connected"> & {
        connected?: false;
      },
      candidates: readonly HarnessId[]
    ) => {
      const harnesses = harnessesRunning(provider, candidates, enabledModels);
      if (harnesses.length > 0) {
        connections.push({ connected: true, ...connection, provider, providerName, harnesses });
      }
    };

    const active = pinnable
      ? accounts.filter(
          (account) =>
            account.provider === provider && account.status === "active" && !account.archivedAt
        )
      : [];
    // Nothing is known of how the provider is connected, so nothing is known to be missing.
    const unknown = !statusesKnown && providerConnections === undefined;
    if (unknown && active.length === 0) {
      add(
        {
          id: `${provider}|default`,
          label: "Default connection",
          mode: "default",
          selection: undefined,
          isDefault: true,
          isDefaultKey: false,
        },
        getHarnessesForProvider(provider)
      );
      continue;
    }

    const keys = statusesKnown ? (status?.apiKey?.keys ?? []).filter((key) => !key.unreadable) : [];
    const keyConnected = statusesKnown
      ? status?.apiKey?.configured === true
      : coarse
        ? coarse.apiKey
        : unknown;
    const apiKeyHarnesses = getHarnessesForProviderAuth(provider, "api_key");
    const defaultKey = keys.find((key) => key.isDefault) ?? keys[0];
    // Only providers that accept pins can have a key other than the default chosen.
    const listedKeys = pinnable ? keys : keys.filter((key) => key.id === defaultKey?.id);
    if (listedKeys.length > 0) {
      for (const key of listedKeys) {
        const isDefaultKey = key.id === defaultKey?.id;
        add(
          {
            id: `${provider}|key|${key.id}`,
            label: listedKeys.length > 1 ? apiKeyLabel(provider, key) : credentialLabel(provider),
            mode: "api_key",
            selection: pinnable ? { mode: "api_key", accountId: key.id } : undefined,
            isDefault:
              providerDefault && !followsApiKey
                ? providerDefault.providerAccountId === key.id
                : isDefaultKey,
            isDefaultKey,
          },
          apiKeyHarnesses
        );
      }
    } else if (keyConnected) {
      add(
        {
          id: `${provider}|key`,
          label: credentialLabel(provider),
          mode: "api_key",
          selection: pinnable ? { mode: "api_key" } : undefined,
          isDefault: !providerDefault || followsApiKey,
          isDefaultKey: true,
        },
        apiKeyHarnesses
      );
    } else if (followsApiKey) {
      // Following the default means an API key nobody has stored; say so rather than show the
      // subscription, which only a pin selects.
      add(
        {
          id: `${provider}|default`,
          label: "Not connected",
          mode: "default",
          selection: undefined,
          isDefault: true,
          isDefaultKey: false,
          connected: false,
        },
        apiKeyHarnesses
      );
    }

    if (!pinnable) continue;
    const accountHarnesses = getHarnessesForProviderAuth(provider, "provider_account");
    if (isPersonalProvider(provider)) {
      // Nobody may use another person's account, and only its owner can sign in to one. A session
      // also signs in when the default account is no longer active.
      const defaultUsable = active.some(
        (account) => account.id === providerDefault?.providerAccountId
      );
      const followed = sources.forEveryone
        ? { id: `${provider}|own`, label: "Each person's own account" }
        : !sources.unattended && accountsKnown && defaultsKnown && !defaultUsable
          ? { id: `${provider}|sign-in`, label: SIGN_IN_LABEL }
          : undefined;
      if (followed) {
        add(
          {
            ...followed,
            mode: "default",
            selection: undefined,
            isDefault: true,
            isDefaultKey: false,
          },
          accountHarnesses
        );
      }
      if (sources.forEveryone) continue;
    }
    for (const account of active) {
      add(
        {
          id: `${provider}|account|${account.id}`,
          label:
            active.length > 1
              ? `${subscriptionLabel(provider)} · ${account.displayName}`
              : subscriptionLabel(provider),
          mode: "provider_account",
          selection: { mode: "provider_account", accountId: account.id },
          isDefault: !followsApiKey && providerDefault?.providerAccountId === account.id,
          isDefaultKey: false,
        },
        accountHarnesses
      );
    }
    // Accounts that cannot be read cannot be pinned, only followed through the default.
    const unreadableSubscription =
      active.length === 0 &&
      !accountsKnown &&
      (statusesKnown ? status?.subscription?.connected === true : coarse?.subscription === true);
    // With the provider's default unreadable, following it is a choice of its own: a pin to
    // anything else would not follow it.
    const own = connections.slice(groupStart);
    const unreadableHarnesses = unreadableSubscription
      ? harnessesRunning(provider, accountHarnesses, enabledModels)
      : [];
    if (
      (!defaultsKnown || unreadableSubscription) &&
      !own.some((connection) => connection.mode === "default") &&
      (own.length > 0 || unreadableHarnesses.length > 0)
    ) {
      connections.splice(groupStart, 0, {
        id: `${provider}|default`,
        provider,
        providerName,
        label: "Default connection",
        mode: "default",
        selection: undefined,
        isDefault: true,
        isDefaultKey: false,
        harnesses: HARNESS_IDS.filter(
          (harness) =>
            unreadableHarnesses.includes(harness) ||
            own.some((connection) => connection.harnesses.includes(harness))
        ),
        connected: true,
      });
    }
  }
  return connections.map((connection) => ({
    ...connection,
    isDefault: connection.isDefault && (defaultsKnown || connection.mode === "default"),
  }));
}

/** The provider a configuration authenticates with: its model's, else the one it pins. */
export function authProviderOf(
  model: string,
  harness: HarnessId,
  selections: ModelProviderSelections,
  ignoredProviders: readonly ModelProviderId[] = []
): ModelProviderId | undefined {
  const fromModel = model ? getModelProviderId(model) : undefined;
  if (fromModel) return fromModel;
  return SUBSCRIPTION_PROVIDER_IDS.find(
    (provider) =>
      selections[provider] !== undefined &&
      !ignoredProviders.includes(provider) &&
      getHarnessesForProvider(provider).includes(harness)
  );
}

/**
 * The connection a configuration uses for its provider: the pinned one, else the provider's
 * default when the harness can use it, else its default API key, else the first the harness can
 * use. Undefined when there is none.
 */
export function currentAuthConnection(
  provider: ModelProviderId,
  harness: HarnessId,
  pin: ProviderAuthSelection | undefined,
  connections: readonly AuthConnection[]
): AuthConnection | undefined {
  const own = connections.filter((connection) => connection.provider === provider);
  if (pin) {
    // An API key pin without a key follows the provider's default key.
    if (pin.mode === "api_key" && !pin.accountId) {
      return own.find((connection) => connection.mode === "api_key" && connection.isDefaultKey);
    }
    return own.find(
      (connection) =>
        connection.selection?.mode === pin.mode && connection.selection.accountId === pin.accountId
    );
  }
  const usable = own.filter((connection) => connection.harnesses.includes(harness));
  return (
    usable.find((connection) => connection.isDefault) ??
    usable.find((connection) => connection.isDefaultKey) ??
    usable[0]
  );
}

/** Stands in for a saved choice that has no connection now, so it stays visible, disabled. */
function missingConnection(provider: ModelProviderId, pinned: boolean): AuthConnection {
  return {
    id: `${provider}|missing`,
    provider,
    providerName: providerNameOf(provider),
    label: pinned ? "Unavailable connection" : "Not connected",
    mode: "default",
    selection: undefined,
    isDefault: false,
    isDefaultKey: false,
    harnesses: [],
    connected: false,
  };
}

/** What an agent configuration holds, whichever surface edits it. */
export interface AgentSelection {
  /** Undefined inherits the harness from the level above. */
  harness: HarnessId | undefined;
  /** Empty means no model chosen: the system default, or inherited. */
  model: string;
  /** Empty means the model's default effort. */
  reasoningEffort: string;
  providerSelections: ModelProviderSelections;
}

export interface AgentConfigContext {
  connections: readonly AuthConnection[];
  /** Every enabled model; offered where the harness can run it and the provider is connected. */
  enabledModelOptions: ModelCategory[];
  /** How each provider is connected; undefined while unknown, which hides no model. */
  providerConnections?: readonly ProviderConnection[];
  /** Harness the configuration runs on while its own is undefined. */
  inheritedHarness?: HarnessId;
  /** Providers whose pins belong to something else (classification) and survive a change. */
  keepPinsFor?: readonly ModelProviderId[];
  /**
   * Sessions may run a model of another provider than the one configured (a model label or a
   * person's preference) or classify with one, so its pin survives choosing a connection.
   */
  keepOtherPins?: boolean;
}

export interface AgentConfigView {
  /** The chosen authentication provider; undefined while none is chosen. */
  provider: ModelProviderId | undefined;
  /** Connections to offer, with a disabled placeholder for a saved choice no longer connected. */
  connections: AuthConnection[];
  connection: AuthConnection | undefined;
  /** The harness the configuration runs on. */
  harness: HarnessId;
  harnessOptions: HarnessId[];
  /** Models of the provider the harness can run; every model it can run and reach without one. */
  modelOptions: ModelCategory[];
}

function providerModelOptions(
  provider: ModelProviderId | undefined,
  harness: HarnessId,
  context: AgentConfigContext,
  /** False for a provider chosen through a connection, which is connected by being offered. */
  requireConnected = true
): ModelCategory[] {
  return context.enabledModelOptions
    .map((group) => ({
      ...group,
      models: group.models.filter((model) => {
        if (!harnessSupportsModel(harness, model.id)) return false;
        const modelProvider = model.provider ?? getModelProviderId(model.id);
        if (provider && modelProvider !== provider) return false;
        return (
          !requireConnected ||
          !context.providerConnections ||
          isProviderConnectedForHarness(harness, modelProvider, context.providerConnections)
        );
      }),
    }))
    .filter((group) => group.models.length > 0);
}

function modelIds(options: ModelCategory[]): string[] {
  return options.flatMap((group) => group.models.map((model) => model.id));
}

function validEffort(harness: HarnessId, model: string, effort: string): string {
  return effort && model && isValidHarnessReasoningEffort(harness, model, effort) ? effort : "";
}

/**
 * The pins in `keep` that still belong to something else on `harness`: a provider the harness
 * runs is authenticated by the configuration itself, so a pin for it would become a session pin,
 * unless the session authenticates with another provider (`sessionProvider`).
 */
function keptPins(
  selections: ModelProviderSelections,
  keep: readonly ModelProviderId[] = [],
  harness: HarnessId,
  sessionProvider?: ModelProviderId
): ModelProviderSelections {
  const kept: ModelProviderSelections = {};
  for (const provider of keep) {
    if (
      isSubscriptionProviderId(provider) &&
      selections[provider] &&
      (!getHarnessesForProvider(provider).includes(harness) ||
        (sessionProvider !== undefined && sessionProvider !== provider))
    ) {
      kept[provider] = selections[provider];
    }
  }
  return kept;
}

/** What each control of an agent configuration offers, given the provider chosen. */
export function resolveAgentConfig(
  selection: AgentSelection,
  context: AgentConfigContext
): AgentConfigView {
  const harness = selection.harness ?? context.inheritedHarness ?? DEFAULT_HARNESS;
  const provider = authProviderOf(
    selection.model,
    harness,
    selection.providerSelections,
    context.keepPinsFor
  );
  if (!provider) {
    return {
      provider,
      connections: [...context.connections],
      connection: undefined,
      harness,
      harnessOptions: [...HARNESS_IDS],
      modelOptions: providerModelOptions(undefined, harness, context),
    };
  }
  const pin = isSubscriptionProviderId(provider)
    ? selection.providerSelections[provider]
    : undefined;
  const current = currentAuthConnection(provider, harness, pin, context.connections);
  const placeholder = current ? undefined : missingConnection(provider, pin !== undefined);
  const connection = current ?? placeholder;
  const options = connection?.connected
    ? [...connection.harnesses]
    : getHarnessesForProvider(provider);
  return {
    provider,
    connections: placeholder ? [...context.connections, placeholder] : [...context.connections],
    connection,
    harness,
    // A saved harness that cannot serve the connection stays visible rather than going blank.
    harnessOptions: options.includes(harness) ? options : [...options, harness],
    modelOptions: providerModelOptions(provider, harness, context),
  };
}

/**
 * Authenticate with another connection. The harness, model and effort are kept while they still
 * fit it and otherwise move to the first that does. Pins for other providers are dropped, since
 * the configuration no longer shows them, except those in `keepPinsFor`, or all of them with
 * `keepOtherPins`.
 */
export function chooseAuthConnection(
  selection: AgentSelection,
  connection: AuthConnection,
  context: AgentConfigContext
): AgentSelection {
  const inherited = context.inheritedHarness ?? DEFAULT_HARNESS;
  const harness = connection.harnesses.includes(selection.harness ?? inherited)
    ? selection.harness
    : connection.harnesses[0];
  const effectiveHarness = harness ?? inherited;
  const ids = modelIds(providerModelOptions(connection.provider, effectiveHarness, context, false));
  const model = ids.includes(selection.model)
    ? selection.model
    : (ids.find((id) => id === DEFAULT_MODEL) ?? ids[0] ?? "");
  const providerSelections = context.keepOtherPins
    ? { ...reconcileProviderSelectionsForHarness(effectiveHarness, selection.providerSelections) }
    : keptPins(
        selection.providerSelections,
        context.keepPinsFor,
        effectiveHarness,
        connection.provider
      );
  if (isSubscriptionProviderId(connection.provider)) delete providerSelections[connection.provider];
  // The provider's default connection is followed, not pinned, so it keeps following the default.
  if (
    connection.selection &&
    !connection.isDefault &&
    isSubscriptionProviderId(connection.provider)
  ) {
    providerSelections[connection.provider] = connection.selection;
  }
  return {
    harness,
    model,
    reasoningEffort: validEffort(effectiveHarness, model, selection.reasoningEffort),
    providerSelections,
  };
}

/** Run on another harness: the model stays when it can run there, else the provider's first does. */
export function chooseAgentHarness(
  selection: AgentSelection,
  harness: HarnessId | undefined,
  context: AgentConfigContext
): AgentSelection {
  const inherited = context.inheritedHarness ?? DEFAULT_HARNESS;
  const effectiveHarness = harness ?? inherited;
  const provider = authProviderOf(
    selection.model,
    selection.harness ?? inherited,
    selection.providerSelections,
    context.keepPinsFor
  );
  const ids = modelIds(providerModelOptions(provider, effectiveHarness, context));
  let model = "";
  if (selection.model) {
    if (ids.includes(selection.model)) model = selection.model;
    else if (provider) model = ids[0] ?? "";
    else if (harnessSupportsModel(effectiveHarness, selection.model)) model = selection.model;
  }
  return {
    harness,
    model,
    reasoningEffort: validEffort(effectiveHarness, model, selection.reasoningEffort),
    providerSelections: reconcileProviderSelectionsForHarness(
      effectiveHarness,
      selection.providerSelections
    ),
  };
}

/** Run another model of the provider: the effort stays when the model supports it. */
export function chooseAgentModel(
  selection: AgentSelection,
  model: string,
  context: AgentConfigContext
): AgentSelection {
  const harness = selection.harness ?? context.inheritedHarness ?? DEFAULT_HARNESS;
  return {
    ...selection,
    model,
    reasoningEffort: validEffort(harness, model, selection.reasoningEffort),
  };
}

/** Choose no provider: the model is unset again and only pins kept for something else remain. */
export function clearAuthConnection(
  selection: AgentSelection,
  context: AgentConfigContext
): AgentSelection {
  return {
    ...selection,
    model: "",
    reasoningEffort: "",
    providerSelections: keptPins(
      selection.providerSelections,
      context.keepPinsFor,
      context.inheritedHarness ?? DEFAULT_HARNESS
    ),
  };
}
