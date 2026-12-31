"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { Switch } from "@/components/ui/switch";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useModelProviderSettings } from "@/hooks/use-model-provider-settings";

export function UserProvidersSettingError({ onRetry }: { onRetry: () => void }) {
  return (
    <ErrorBanner role="alert" className="flex items-center justify-between gap-3">
      <span>Failed to check whether members may connect their own providers.</span>
      <Button size="xs" variant="subtle" onClick={onRetry}>
        Retry
      </Button>
    </ErrorBanner>
  );
}

/** The workspace's choice of whether members may connect their own model providers. */
export function UserProvidersPolicy() {
  const { hasPermission } = useCurrentUserAuthorization();
  const { userProvidersEnabled, setUserProvidersEnabled, error, refresh } =
    useModelProviderSettings();
  const [saving, setSaving] = useState(false);

  if (userProvidersEnabled === undefined) {
    return error ? (
      <UserProvidersSettingError onRetry={() => void refresh()} />
    ) : (
      <p className="text-sm text-muted-foreground">Loading the personal providers setting...</p>
    );
  }

  async function save(enabled: boolean) {
    setSaving(true);
    try {
      await setUserProvidersEnabled(enabled);
      toast.success(enabled ? "Personal providers allowed" : "Personal providers turned off");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "Failed to save the setting");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border-muted p-4">
      <label htmlFor="user-providers-enabled" className="min-w-0">
        <span className="block text-sm font-medium text-foreground">
          Allow members to connect their own providers
        </span>
        <span className="mt-1 block text-xs text-muted-foreground">
          Members&apos; own subscriptions and API keys are used by their sessions, and their models
          can be enabled for the workspace. Turning this off keeps what they saved but stops using
          it.
        </span>
      </label>
      <Switch
        id="user-providers-enabled"
        checked={userProvidersEnabled}
        disabled={saving || !hasPermission("provider_accounts.manage")}
        onCheckedChange={(checked) => void save(checked)}
      />
    </div>
  );
}
