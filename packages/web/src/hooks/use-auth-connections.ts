"use client";

import { useMemo } from "react";
import type { ModelProviderId, ProviderConnection } from "@open-inspect/shared/model-providers";
import type { ModelCategory } from "@open-inspect/shared/models";
import { useModelProviders } from "@/hooks/use-model-providers";
import { useProviderAccounts } from "@/hooks/use-provider-accounts";
import {
  listAuthConnections,
  type AgentConfigContext,
  type AuthConnection,
} from "@/lib/auth-connections";

/**
 * The connections a person can authenticate with: stored API keys and subscription accounts where
 * the caller may read them, otherwise what everyone can see of how each provider is connected.
 */
export function useAuthConnections({
  enabledModels,
  providerConnections,
  unattended = false,
  forEveryone = false,
}: {
  enabledModels: readonly string[];
  providerConnections: readonly ProviderConnection[] | undefined;
  /** Whether the connections configure unattended sessions (automations and integrations). */
  unattended?: boolean;
  /** Whether everyone's sessions use the connections (integrations), not one person's. */
  forEveryone?: boolean;
}): { connections: AuthConnection[]; loading: boolean } {
  const providerAccounts = useProviderAccounts();
  const { providers, loading: loadingProviders } = useModelProviders();
  const { accounts, defaults, defaultsKnown, accountsKnown } = providerAccounts;
  const connections = useMemo(
    () =>
      listAuthConnections({
        enabledModels,
        providerStatuses: providers,
        accounts,
        defaults,
        defaultsKnown,
        accountsKnown,
        providerConnections,
        unattended,
        forEveryone,
      }),
    [
      enabledModels,
      providers,
      accounts,
      defaults,
      defaultsKnown,
      accountsKnown,
      providerConnections,
      unattended,
      forEveryone,
    ]
  );
  return { connections, loading: providerAccounts.loading || loadingProviders };
}

/**
 * Everything the provider-first agent configuration (`AgentConfigFields`) of an integration needs
 * from the app: the connections to authenticate with and the enabled models to choose from.
 */
export function useAgentConfigContext({
  enabledModelOptions,
  providerConnections,
  keepPinsFor,
  keepOtherPins,
}: {
  enabledModelOptions: ModelCategory[];
  providerConnections: readonly ProviderConnection[] | undefined;
  /** Providers whose pins belong to something else (classification) and survive a change. */
  keepPinsFor?: readonly ModelProviderId[];
  /** Keep every other provider's pin when a connection is chosen; see `AgentConfigContext`. */
  keepOtherPins?: boolean;
}): { context: AgentConfigContext; connectionsLoading: boolean } {
  const enabledModels = useMemo(
    () => enabledModelOptions.flatMap((group) => group.models.map((model) => model.id)),
    [enabledModelOptions]
  );
  const { connections, loading } = useAuthConnections({
    enabledModels,
    providerConnections,
    unattended: true,
    forEveryone: true,
  });
  const keptKey = keepPinsFor?.join(",") ?? "";
  const context = useMemo<AgentConfigContext>(
    () => ({
      connections,
      enabledModelOptions,
      providerConnections,
      keepPinsFor: keptKey ? (keptKey.split(",") as ModelProviderId[]) : undefined,
      keepOtherPins,
    }),
    [connections, enabledModelOptions, providerConnections, keptKey, keepOtherPins]
  );
  return { context, connectionsLoading: loading };
}
