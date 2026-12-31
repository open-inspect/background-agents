import useSWR from "swr";
import { z, type ZodType } from "zod";
import { useConnectionScope } from "@/hooks/use-connection-scope";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { browserApiFetch, type BrowserApiPath } from "@/lib/browser-api-fetch";
import { scopedApiPath, scopedResourceKey, type ConnectionScope } from "@/lib/connection-scope";
import type { ModelProviderId } from "@open-inspect/shared/model-providers";
import {
  modelProviderAccountDefaultsResponseSchema,
  modelProviderAccountDefaultResponseSchema,
  modelProviderAccountResponseSchema,
  modelProviderAccountsResponseSchema,
  providerAuthorizationCodeStatusResponseSchema,
  providerDeviceAuthorizationIdSchema,
  providerDeviceAuthorizationStatusResponseSchema,
  createModelProviderAccountResponseSchema,
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  SUBSCRIPTION_PROVIDER_IDS,
  subscriptionProviderIdSchema,
  completeProviderAuthorizationCodeRequestSchema,
  startProviderAuthorizationCodeRequestSchema,
  startProviderAuthorizationCodeResponseSchema,
  startProviderDeviceAuthorizationRequestSchema,
  startProviderDeviceAuthorizationResponseSchema,
  type ConnectModelProviderAccountRequest,
  type ModelProviderAccount,
  type ModelProviderAccountDefault,
  type ProviderAuthorizationCodeStatusResponse,
  type ReconnectModelProviderAccountRequest,
  type StartProviderAuthorizationCodeRequest,
  type StartProviderAuthorizationCodeResponse,
  type StartProviderDeviceAuthorizationRequest,
  type StartProviderDeviceAuthorizationResponse,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";

const ACCOUNTS_KEY = "/api/model-provider-accounts";
const DEFAULTS_KEY = "/api/model-provider-account-defaults";
const providerErrorResponseSchema = z.object({
  error: z.string(),
  retryable: z.boolean().optional(),
});

export class ProviderResourceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable?: boolean
  ) {
    super(message);
    this.name = "ProviderResourceError";
  }
}

async function requestProviderResponse(
  path: BrowserApiPath,
  init?: { method?: string; body?: unknown; signal?: AbortSignal }
): Promise<Response> {
  const response = await browserApiFetch(path, {
    method: init?.method,
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init?.signal,
  });
  if (!response.ok) {
    const parsed = providerErrorResponseSchema.safeParse(await response.json().catch(() => null));
    throw new ProviderResourceError(
      (parsed.success && parsed.data.error) || "Provider account request failed",
      response.status,
      parsed.success ? parsed.data.retryable : undefined
    );
  }
  return response;
}

async function requestProviderResource<T>(
  path: BrowserApiPath,
  schema: ZodType<T>,
  init?: { method?: string; body?: unknown; signal?: AbortSignal }
): Promise<T> {
  const response = await requestProviderResponse(path, init);
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new Error("Invalid provider account response");
  return parsed.data;
}

async function requestProviderResourceWithoutContent(
  path: BrowserApiPath,
  init: { method: string; body?: unknown }
): Promise<void> {
  const response = await requestProviderResponse(path, init);
  if (response.status !== 204) throw new Error("Invalid provider account response");
}

/**
 * The subscription accounts and provider defaults of one scope: the surrounding
 * `ConnectionScopeContext`, unless `options.scope` names it. `enabled: false` reads nothing.
 */
export function useProviderAccounts(options: { scope?: ConnectionScope; enabled?: boolean } = {}) {
  const contextScope = useConnectionScope();
  const scope = options.scope ?? contextScope;
  const {
    authorization,
    loading: authorizationLoading,
    error: authorizationError,
    hasPermission,
  } = useCurrentUserAuthorization();
  // Everyone may read their own connections.
  const canRead =
    (options.enabled ?? true) && (scope === "personal" || hasPermission("provider_accounts.read"));
  const accountsKey = scopedResourceKey(ACCOUNTS_KEY, scope, authorization?.userId);
  const defaultsKey = scopedResourceKey(DEFAULTS_KEY, scope, authorization?.userId);
  const accounts = useSWR(canRead ? accountsKey : null, async () => {
    return (
      await requestProviderResource(
        scopedApiPath(ACCOUNTS_KEY, scope),
        modelProviderAccountsResponseSchema
      )
    ).accounts;
  });
  const defaults = useSWR(canRead ? defaultsKey : null, async () => {
    return (
      await requestProviderResource(
        scopedApiPath(DEFAULTS_KEY, scope),
        modelProviderAccountDefaultsResponseSchema
      )
    ).defaults;
  });

  return {
    providers: SUBSCRIPTION_PROVIDER_IDS.map((provider) => ({
      provider,
      ...SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider],
    })),
    accounts: (accounts.data ?? []) as ModelProviderAccount[],
    defaults: (defaults.data ?? []) as ModelProviderAccountDefault[],
    /** False until the defaults have been read: without permission, or while the first read is pending or failed. */
    defaultsKnown: defaults.data !== undefined,
    /** False until the accounts have been read, like `defaultsKnown`. */
    accountsKnown: accounts.data !== undefined,
    loading:
      (canRead && scope === "personal" && !!authorizationLoading) ||
      accounts.isLoading ||
      defaults.isLoading,
    // A personal read cannot start without knowing who is signed in.
    error:
      accounts.error ??
      defaults.error ??
      (canRead && scope === "personal" && !authorization ? authorizationError : undefined),
    refresh: async () => Promise.all([accounts.mutate(), defaults.mutate()]),
  };
}

export async function connectProviderAccount(
  input: ConnectModelProviderAccountRequest,
  scope: ConnectionScope = "workspace"
) {
  return (
    await requestProviderResource(
      scopedApiPath(ACCOUNTS_KEY, scope),
      createModelProviderAccountResponseSchema,
      { method: "POST", body: input }
    )
  ).account;
}

export async function startProviderDeviceAuthorization(
  provider: SubscriptionProviderId,
  input: StartProviderDeviceAuthorizationRequest,
  scope: ConnectionScope = "workspace"
): Promise<StartProviderDeviceAuthorizationResponse> {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const request = startProviderDeviceAuthorizationRequestSchema.parse(input);
  return requestProviderResource(
    scopedApiPath(`${ACCOUNTS_KEY}/device-authorizations/${parsedProvider}`, scope),
    startProviderDeviceAuthorizationResponseSchema,
    { method: "POST", body: request }
  );
}

export async function pollProviderDeviceAuthorization(
  provider: SubscriptionProviderId,
  transactionId: string,
  signal?: AbortSignal,
  scope: ConnectionScope = "workspace"
) {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const id = providerDeviceAuthorizationIdSchema.parse(transactionId);
  return requestProviderResource(
    scopedApiPath(`${ACCOUNTS_KEY}/device-authorizations/${parsedProvider}/${id}/poll`, scope),
    providerDeviceAuthorizationStatusResponseSchema,
    { method: "POST", body: {}, signal }
  );
}

export async function cancelProviderDeviceAuthorization(
  provider: SubscriptionProviderId,
  transactionId: string,
  scope: ConnectionScope = "workspace"
) {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const id = providerDeviceAuthorizationIdSchema.parse(transactionId);
  await requestProviderResourceWithoutContent(
    scopedApiPath(`${ACCOUNTS_KEY}/device-authorizations/${parsedProvider}/${id}`, scope),
    { method: "DELETE" }
  );
}

export async function startProviderAuthorizationCode(
  provider: SubscriptionProviderId,
  input: StartProviderAuthorizationCodeRequest,
  scope: ConnectionScope = "workspace"
): Promise<StartProviderAuthorizationCodeResponse> {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const request = startProviderAuthorizationCodeRequestSchema.parse(input);
  return requestProviderResource(
    scopedApiPath(`${ACCOUNTS_KEY}/authorization-codes/${parsedProvider}`, scope),
    startProviderAuthorizationCodeResponseSchema,
    { method: "POST", body: request }
  );
}

export async function readProviderAuthorizationCodeStatus(
  provider: SubscriptionProviderId,
  transactionId: string,
  signal?: AbortSignal,
  scope: ConnectionScope = "workspace"
): Promise<ProviderAuthorizationCodeStatusResponse> {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const id = providerDeviceAuthorizationIdSchema.parse(transactionId);
  return requestProviderResource(
    scopedApiPath(`${ACCOUNTS_KEY}/authorization-codes/${parsedProvider}/${id}`, scope),
    providerAuthorizationCodeStatusResponseSchema,
    { signal }
  );
}

export async function completeProviderAuthorizationCode(
  provider: SubscriptionProviderId,
  transactionId: string,
  code: string,
  signal?: AbortSignal,
  scope: ConnectionScope = "workspace"
): Promise<ProviderAuthorizationCodeStatusResponse> {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const id = providerDeviceAuthorizationIdSchema.parse(transactionId);
  const request = completeProviderAuthorizationCodeRequestSchema.parse({ code });
  return requestProviderResource(
    scopedApiPath(`${ACCOUNTS_KEY}/authorization-codes/${parsedProvider}/${id}/complete`, scope),
    providerAuthorizationCodeStatusResponseSchema,
    { method: "POST", body: request, signal }
  );
}

export async function cancelProviderAuthorizationCode(
  provider: SubscriptionProviderId,
  transactionId: string,
  scope: ConnectionScope = "workspace"
) {
  const parsedProvider = subscriptionProviderIdSchema.parse(provider);
  const id = providerDeviceAuthorizationIdSchema.parse(transactionId);
  await requestProviderResourceWithoutContent(
    scopedApiPath(`${ACCOUNTS_KEY}/authorization-codes/${parsedProvider}/${id}`, scope),
    { method: "DELETE" }
  );
}

export async function renameProviderAccount(
  id: string,
  displayName: string,
  scope: ConnectionScope = "workspace"
) {
  return (
    await requestProviderResource(
      scopedApiPath(`${ACCOUNTS_KEY}/${id}`, scope),
      modelProviderAccountResponseSchema,
      { method: "PATCH", body: { displayName } }
    )
  ).account;
}

export async function reconnectProviderAccount(
  id: string,
  input: ReconnectModelProviderAccountRequest,
  scope: ConnectionScope = "workspace"
) {
  return (
    await requestProviderResource(
      scopedApiPath(`${ACCOUNTS_KEY}/${id}/reconnect`, scope),
      modelProviderAccountResponseSchema,
      { method: "POST", body: input }
    )
  ).account;
}

export async function runProviderAccountAction(
  id: string,
  action: "verify" | "disable" | "enable",
  scope: ConnectionScope = "workspace"
) {
  return (
    await requestProviderResource(
      scopedApiPath(`${ACCOUNTS_KEY}/${id}/${action}`, scope),
      modelProviderAccountResponseSchema,
      { method: "POST", body: {} }
    )
  ).account;
}

export async function archiveProviderAccount(id: string, scope: ConnectionScope = "workspace") {
  return requestProviderResourceWithoutContent(scopedApiPath(`${ACCOUNTS_KEY}/${id}`, scope), {
    method: "DELETE",
  });
}

/** Sets the provider's default connection: a subscription account or an API key id. */
export async function setProviderAccountDefault(
  provider: ModelProviderId,
  providerAccountId: string,
  scope: ConnectionScope = "workspace"
) {
  return (
    await requestProviderResource(
      scopedApiPath(`${DEFAULTS_KEY}/${provider}`, scope),
      modelProviderAccountDefaultResponseSchema,
      { method: "PUT", body: { providerAccountId } }
    )
  ).default;
}

/** Sets the provider's default API key, used whenever a session needs a key. */
export async function setProviderDefaultApiKey(
  provider: ModelProviderId,
  keyId: string,
  scope: ConnectionScope = "workspace"
) {
  return (
    await requestProviderResource(
      scopedApiPath(`${DEFAULTS_KEY}/${provider}/api-key`, scope),
      modelProviderAccountDefaultResponseSchema,
      { method: "PUT", body: { keyId } }
    )
  ).default;
}

/**
 * Clears the provider's default connection. The default API key, when there is one, becomes the
 * default in its place.
 */
export async function removeProviderAccountDefault(
  provider: ModelProviderId,
  scope: ConnectionScope = "workspace"
) {
  await requestProviderResourceWithoutContent(scopedApiPath(`${DEFAULTS_KEY}/${provider}`, scope), {
    method: "DELETE",
  });
}
