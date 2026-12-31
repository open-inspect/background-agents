"use client";

import { useMemo } from "react";
import type { ModelProviderId, ProviderConnection } from "@open-inspect/shared/model-providers";
import type { ModelCategory } from "@open-inspect/shared/models";
import { useModelProviders } from "@/hooks/use-model-providers";
import { usePersonalConnections } from "@/hooks/use-personal-connections";
import { useProviderAccounts } from "@/hooks/use-provider-accounts";
import {
  listAuthConnections,
  withPersonalConnections,
  type AgentConfigContext,
  type AuthConnection,
} from "@/lib/auth-connections";

/**
 * The connections a person can authenticate with: stored API keys and subscription accounts where
 * the caller may read them, otherwise what everyone can see of how each provider is connected.
 *
 * `includePersonal` adds the caller's own connections, for configuring a session they create.
 * Saved configurations (automations, integrations) may only name the workspace's.
 */
export function useAuthConnections({
  enabledModels,
  providerConnections,
  includePersonal = false,
}: {
  enabledModels: readonly string[];
  providerConnections: readonly ProviderConnection[] | undefined;
  includePersonal?: boolean;
}): { connections: AuthConnection[]; loading: boolean } {
  const providerAccounts = useProviderAccounts();
  const { providers, loading: loadingProviders } = useModelProviders();
  const personal = usePersonalConnections({ enabled: includePersonal });
  const { accounts, defaults, accountsKnown } = providerAccounts;
  // While the user's own connections are unknown, so is which one is their default. No workspace
  // connection is then taken for it, so choosing one pins it.
  const defaultsKnown =
    providerAccounts.defaultsKnown && (!includePersonal || personal.connectionsKnown);
  const workspaceConnections = useMemo(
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
  const connections =
    personal.statuses.length === 0
      ? workspaceConnections
      : withPersonalConnections(
          workspaceConnections,
          listAuthConnections({
            enabledModels,
            providerStatuses: personal.statuses,
            accounts: personal.accounts,
            defaults: personal.defaults,
            defaultsKnown: personal.defaultsKnown,
            accountsKnown: personal.accountsKnown,
            // The user's own statuses are complete, so nothing is inferred from the shared summary.
            providerConnections: [],
          })
        );
  return {
    connections,
    loading: providerAccounts.loading || loadingProviders || personal.loading,
  };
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
