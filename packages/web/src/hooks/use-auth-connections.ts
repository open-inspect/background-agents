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
}: {
  enabledModels: readonly string[];
  providerConnections: readonly ProviderConnection[] | undefined;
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
      }),
    [
      enabledModels,
      providers,
      accounts,
      defaults,
      defaultsKnown,
      accountsKnown,
      providerConnections,
    ]
  );
  return { connections, loading: providerAccounts.loading || loadingProviders };
}

/**
 * Everything the provider-first agent configuration (`AgentConfigFields`) needs from the app:
 * the connections to authenticate with and the enabled models to choose from.
 */
export function useAgentConfigContext({
  enabledModelOptions,
  providerConnections,
  keepPinsFor,
}: {
  enabledModelOptions: ModelCategory[];
  providerConnections: readonly ProviderConnection[] | undefined;
  /** Providers whose pins belong to something else (classification) and survive a change. */
  keepPinsFor?: readonly ModelProviderId[];
}): { context: AgentConfigContext; connectionsLoading: boolean } {
  const enabledModels = useMemo(
    () => enabledModelOptions.flatMap((group) => group.models.map((model) => model.id)),
    [enabledModelOptions]
  );
  const { connections, loading } = useAuthConnections({ enabledModels, providerConnections });
  const keptKey = keepPinsFor?.join(",") ?? "";
  const context = useMemo<AgentConfigContext>(
    () => ({
      connections,
      enabledModelOptions,
      providerConnections,
      keepPinsFor: keptKey ? (keptKey.split(",") as ModelProviderId[]) : undefined,
    }),
    [connections, enabledModelOptions, providerConnections, keptKey]
  );
  return { context, connectionsLoading: loading };
}
