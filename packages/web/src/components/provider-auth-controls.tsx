"use client";

import type {
  ModelProviderAccount,
  ModelProviderAccountDefault,
  ProviderAuthSelection,
  SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { SUBSCRIPTION_PROVIDER_DISPLAY_METADATA } from "@open-inspect/shared/types/provider-accounts";
import {
  HARNESS_IDS,
  getHarnessLabel,
  harnessSupportsProviderAuth,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  formatSecretFingerprint,
  getModelProvider,
  type ModelProviderConnectionStatus,
} from "@open-inspect/shared/model-providers";
import { Label } from "@/components/ui/label";
import { SubscriptionProviderIcon } from "@/components/subscription-provider-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const POLICY = "policy"; // Only when the default connection cannot be identified.
const DEFAULT_MARKER = "Default";
const API_KEY = "api_key";
const ACCOUNT_PREFIX = "account:";
const DEFAULT_API_KEY_NAME = "API key";
const DEFAULT_UNATTENDED = false;
const DEFAULT_VARIANT = "select";
const DEFAULT_DISABLED = false;

/**
 * How the provider's API key connection is named: its display name (or "API key") plus its
 * fingerprint. `undefined` status means the status is not known (yet), which reads as connected.
 */
export function apiKeyOptionLabel(
  provider: SubscriptionProviderId,
  status: ModelProviderConnectionStatus["apiKey"] | undefined
): string {
  if (status === undefined) return DEFAULT_API_KEY_NAME;
  if (!status?.configured) return `${DEFAULT_API_KEY_NAME} (not connected)`;
  const fingerprint = getModelProvider(provider)
    ?.apiKey?.fields.map((field) => formatSecretFingerprint(status.fields?.[field.name]))
    .find(Boolean);
  const name = status.displayName || DEFAULT_API_KEY_NAME;
  return fingerprint ? `${name} (${fingerprint})` : name;
}

export function ProviderAuthControls({
  provider,
  accounts,
  defaultValue,
  value,
  onChange,
  unattended = DEFAULT_UNATTENDED,
  variant = DEFAULT_VARIANT,
  disabled = DEFAULT_DISABLED,
  harness,
  apiKey,
}: {
  provider: SubscriptionProviderId;
  accounts: ModelProviderAccount[];
  defaultValue?: ModelProviderAccountDefault;
  /** An explicit selection; undefined follows the provider's default connection. */
  value?: ProviderAuthSelection;
  onChange: (value: ProviderAuthSelection | undefined) => void;
  /** The selection is for unattended runs, which may default to the API key. */
  unattended?: boolean;
  variant?: "select" | "menu";
  disabled?: boolean;
  /** Harness the selection is for; a harness that cannot select an account for this provider lists them disabled. */
  harness?: HarnessId;
  /** The provider's API key status from GET /model-providers; omit while it is unknown. */
  apiKey?: ModelProviderConnectionStatus["apiKey"];
}) {
  const accountsSelectable =
    harness === undefined || harnessSupportsProviderAuth(harness, provider, "provider_account");
  const connected = accounts.filter(
    (account) => account.provider === provider && account.status === "active" && !account.archivedAt
  );
  const needsLabel = HARNESS_IDS.filter((id) =>
    harnessSupportsProviderAuth(id, provider, "provider_account")
  )
    .map(getHarnessLabel)
    .join(" or ");
  const accountOptionValue = (account: ModelProviderAccount) => `${ACCOUNT_PREFIX}${account.id}`;
  const accountLabel = (account: ModelProviderAccount) =>
    accountsSelectable
      ? account.displayName
      : `${account.displayName} (${needsLabel ? `needs ${needsLabel}` : "not supported"})`;
  const apiKeyLabel = apiKeyOptionLabel(provider, apiKey);
  const apiKeyUnavailable = apiKey !== undefined && !apiKey?.configured;

  // The connection used when nothing is pinned: the default account, else the API key.
  const defaultIsApiKey =
    !accountsSelectable ||
    !defaultValue ||
    (unattended && defaultValue.unattendedMode === "api_key");
  const defaultAccount = defaultIsApiKey
    ? undefined
    : connected.find((account) => account.id === defaultValue?.providerAccountId);
  const defaultOption = defaultIsApiKey
    ? API_KEY
    : defaultAccount
      ? accountOptionValue(defaultAccount)
      : undefined;

  const explicitOption = value
    ? value.mode === "api_key"
      ? API_KEY
      : `${ACCOUNT_PREFIX}${value.accountId}`
    : undefined;
  const selected = explicitOption ?? defaultOption ?? POLICY;
  const missingAccountId =
    value?.mode === "provider_account" &&
    !connected.some((account) => account.id === value.accountId)
      ? value.accountId
      : undefined;
  const withDefault = (option: string, label: string) =>
    option === defaultOption ? `${label} · ${DEFAULT_MARKER}` : label;
  const optionLabel = (option: string): string => {
    if (option === POLICY) return `Unavailable account · ${DEFAULT_MARKER}`;
    if (option === API_KEY) return withDefault(option, apiKeyLabel);
    const account = connected.find((item) => accountOptionValue(item) === option);
    return withDefault(option, account ? accountLabel(account) : "Unavailable account");
  };
  const triggerSelectionLabel = optionLabel(selected);
  const onlyApiKeyNote =
    !accountsSelectable && connected.length > 0
      ? `Connected accounts need ${needsLabel || "another harness"}; only the API key can be used here.`
      : undefined;
  const providerName = SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].displayName;
  const handleChange = (next: string) => {
    if (disabled) return;
    // Choosing the default connection follows the default instead of pinning it.
    if (next === POLICY || next === defaultOption) onChange(undefined);
    else if (next === API_KEY) onChange({ mode: "api_key" });
    else onChange({ mode: "provider_account", accountId: next.slice(ACCOUNT_PREFIX.length) });
  };
  const options: { value: string; label: string; title?: string; disabled: boolean }[] = [
    ...(selected === POLICY ? [{ value: POLICY, label: optionLabel(POLICY), disabled: true }] : []),
    ...(missingAccountId
      ? [
          {
            value: `${ACCOUNT_PREFIX}${missingAccountId}`,
            label: "Unavailable account",
            disabled: true,
          },
        ]
      : []),
    ...connected.map((account) => ({
      value: accountOptionValue(account),
      label: optionLabel(accountOptionValue(account)),
      title: account.externalAccountId ?? undefined,
      disabled: !accountsSelectable,
    })),
    { value: API_KEY, label: optionLabel(API_KEY), disabled: apiKeyUnavailable },
  ];

  if (variant === "menu") {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={`rounded p-1 transition hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${value ? "text-accent" : "text-muted-foreground"}`}
            aria-label={`${providerName} authentication options, ${triggerSelectionLabel}`}
            title={`${providerName} authentication`}
            disabled={disabled}
          >
            <SubscriptionProviderIcon provider={provider} className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="w-52 max-w-[calc(100vw-2rem)]">
          <DropdownMenuLabel>Session options</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger
              disabled={disabled}
              aria-label={`${providerName} authentication`}
            >
              <SubscriptionProviderIcon provider={provider} className="size-3.5" />
              authentication
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              collisionPadding={8}
              className="w-36 max-w-[calc(100vw-2rem)] sm:w-72"
            >
              <DropdownMenuRadioGroup value={selected} onValueChange={handleChange}>
                {options.map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    disabled={disabled || option.disabled}
                    title={option.title}
                  >
                    <span className="truncate">{option.label}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {onlyApiKeyNote && (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">{onlyApiKeyNote}</p>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor={`provider-auth-${provider}`} className="flex items-center gap-1.5">
        <SubscriptionProviderIcon provider={provider} className="size-4" />
        authentication
      </Label>
      <Select value={selected} onValueChange={handleChange} disabled={disabled}>
        <SelectTrigger
          id={`provider-auth-${provider}`}
          aria-label={`${providerName} authentication`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              title={option.title}
            >
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {accountsSelectable
          ? "Provider-account mode overrides this provider's API key for the session."
          : `${getHarnessLabel(harness!)} runs ${providerName} on its API key; connected accounts need ${needsLabel || "another harness"}.`}
      </p>
    </div>
  );
}
