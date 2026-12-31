"use client";

import { useModelProviders } from "@/hooks/use-model-providers";
import { usePersonalConnections } from "@/hooks/use-personal-connections";
import { useProviderAccounts } from "@/hooks/use-provider-accounts";
import { withPersonalDefaults, withPersonalStatuses } from "@/lib/provider-credentials";

/** The credentials a session the user creates may run on: the workspace's and their own. */
export function useSessionCredentials() {
  const workspace = useProviderAccounts();
  const { providers: workspaceProviders } = useModelProviders();
  const own = usePersonalConnections({ enabled: true });

  return {
    providerAccounts: {
      ...workspace,
      accounts: [...own.accounts, ...workspace.accounts],
      defaults: withPersonalDefaults(workspace.defaults, own.defaults),
      loading: workspace.loading || own.loading,
      /** A saved pin is only dropped once every connection it could name is known. */
      pinsVerifiable: own.connectionsKnown,
    },
    modelProviders: withPersonalStatuses(workspaceProviders, own.statuses),
  };
}
