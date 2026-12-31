import useSWR from "swr";
import {
  apiKeyFallbackStatusSchema,
  type ApiKeyFallbackStatus,
} from "@open-inspect/shared/types/provider-accounts";
import { browserApiFetch } from "@/lib/browser-api-fetch";

const FALLBACK_KEY = "/api/model-provider-account-defaults/openai/api-key-fallback";

async function requestFallback(init?: RequestInit): Promise<ApiKeyFallbackStatus> {
  const response = await browserApiFetch(FALLBACK_KEY, init);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : "API key fallback request failed";
    throw new Error(message);
  }
  return apiKeyFallbackStatusSchema.parse(body);
}

/** Whether ChatGPT accounts hand over to the API key at their usage limit, and today's spend. */
export function useApiKeyFallback() {
  const { data, error, mutate } = useSWR(FALLBACK_KEY, () => requestFallback());
  return {
    status: data,
    error,
    setDailyLimit: async (dailyLimitUsd: number | null) => {
      const updated = await requestFallback({
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dailyLimitUsd }),
      });
      await mutate(updated, { revalidate: false });
    },
  };
}
