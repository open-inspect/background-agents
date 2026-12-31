import useSWR, { mutate as mutateCache } from "swr";
import {
  userModelProviderSettingsSchema,
  type UserModelProviderSettings,
} from "@open-inspect/shared/types/provider-accounts";
import { MODEL_PREFERENCES_KEY } from "@/hooks/use-enabled-models";
import { browserApiFetch, type BrowserApiPath } from "@/lib/browser-api-fetch";

const SETTINGS_KEY = "/api/model-provider-settings";

async function readSettings(response: Response): Promise<UserModelProviderSettings> {
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error("Model provider settings request failed");
  return userModelProviderSettingsSchema.parse(body);
}

/** Whether the workspace lets users connect their own model providers. */
export function useModelProviderSettings({ enabled = true }: { enabled?: boolean } = {}) {
  const { data, error, isLoading, mutate } = useSWR(
    enabled ? SETTINGS_KEY : null,
    async (path: BrowserApiPath) => readSettings(await browserApiFetch(path))
  );

  return {
    /** Undefined until read. */
    userProvidersEnabled: data?.userProvidersEnabled,
    loading: isLoading,
    error,
    refresh: async () => mutate(),
    async setUserProvidersEnabled(userProvidersEnabled: boolean) {
      const saved = await readSettings(
        await browserApiFetch(SETTINGS_KEY, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userProvidersEnabled }),
        })
      );
      await mutate(saved, { revalidate: false });
      // Personal connections start or stop counting towards which models are selectable.
      await mutateCache(MODEL_PREFERENCES_KEY);
    },
  };
}
