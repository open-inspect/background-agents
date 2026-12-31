"use client";

import { ProviderAccountsSettings } from "@/components/settings/provider-accounts-settings";
import { ConnectionScopeContext } from "@/hooks/use-connection-scope";

/** The signed-in user's own model provider connections. */
export function PersonalProvidersSettings() {
  return (
    <ConnectionScopeContext.Provider value="personal">
      <ProviderAccountsSettings />
    </ConnectionScopeContext.Provider>
  );
}
