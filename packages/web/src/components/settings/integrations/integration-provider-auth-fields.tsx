"use client";

import { useId } from "react";
import {
  getHarnessesForProvider,
  getHarnessLabel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { apiKeyCredentialName, withIndefiniteArticle } from "@open-inspect/shared/model-providers";
import { isClassificationProvider } from "@open-inspect/shared/classification";
import { getModelProviderId, getValidModelOrReplacement } from "@open-inspect/shared/models";
import {
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderSelections,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { ProviderAuthControls } from "@/components/provider-auth-controls";
import { useModelProviders } from "@/hooks/use-model-providers";
import { useProviderAccounts } from "@/hooks/use-provider-accounts";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { apiKeyStatusFor } from "@/lib/provider-credentials";
import { setProviderSelection } from "@/lib/provider-selection";

/**
 * The classification model's provider when it needs its own pin: a classification provider that
 * accepts a pin here (from the catalog, such as anthropic, openai, google-vertex or amazon-bedrock)
 * and that the session pickers don't list: `harness` does not run it, or the session's model
 * (`sessionModel`, when chosen) belongs to another provider. Classification uses the integration's `api_key` pin for that
 * provider and ignores subscription pins, so only a stored-credential pin (API key or service
 * account) is offered and saved for it.
 */
export function classificationOnlyPinProvider(
  harness: HarnessId,
  classificationModel: string | undefined,
  sessionModel?: string
): SubscriptionProviderId | undefined {
  const model = getValidModelOrReplacement(classificationModel);
  const provider = model ? getModelProviderId(model) : undefined;
  if (!isClassificationProvider(provider)) return undefined;
  const pinnable = (SUBSCRIPTION_PROVIDER_IDS as readonly string[]).includes(provider);
  if (!pinnable) return undefined;
  const runnableSessionModel = getValidModelOrReplacement(sessionModel);
  const sessionProvider = runnableSessionModel && getModelProviderId(runnableSessionModel);
  const sessionUsesIt = getHarnessesForProvider(provider).includes(harness);
  const otherSessionProvider = sessionProvider !== undefined && sessionProvider !== provider;
  if (sessionUsesIt && !otherSessionProvider) return undefined;
  return provider as SubscriptionProviderId;
}

/**
 * The API-key picker for the classification model's provider when the session harness does not
 * run it (`classificationOnlyPinProvider`). Sessions pick their connection through the
 * authentication provider choice; classification runs outside the session, so it keeps its own
 * pin. Renders nothing when there is no such provider.
 */
export function ClassificationProviderAuthField({
  harness,
  value,
  onChange,
  disabled,
  classificationModel,
  sessionModel,
}: {
  /** The harness the integration's sessions run on at this level. */
  harness: HarnessId;
  /** The model the sessions run at this level, when chosen. */
  sessionModel?: string;
  value: ModelProviderSelections;
  onChange: (next: ModelProviderSelections) => void;
  disabled?: boolean;
  classificationModel: string | undefined;
}) {
  const idPrefix = useId();
  const { hasPermission } = useCurrentUserAuthorization();
  // Without provider_accounts.read the account list is never fetched: treat it as unknown so
  // valid account pins are not shown as unavailable.
  const accountsKnown = hasPermission("provider_accounts.read");
  const providerAccounts = useProviderAccounts();
  const { providers: modelProviders } = useModelProviders();
  const classificationProvider = classificationOnlyPinProvider(
    harness,
    classificationModel,
    sessionModel
  );
  if (!classificationProvider) return null;

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <ProviderAuthControls
        id={`${idPrefix}-${classificationProvider}-classification`}
        provider={classificationProvider}
        harness={harness}
        hideUnusable
        apiKeyOnly
        accountsKnown={accountsKnown}
        apiKey={apiKeyStatusFor(modelProviders, classificationProvider)}
        accounts={providerAccounts.accounts}
        defaultValue={providerAccounts.defaults.find(
          (item) => item.provider === classificationProvider
        )}
        defaultKnown={providerAccounts.defaultsKnown}
        value={value[classificationProvider]}
        disabled={disabled || providerAccounts.loading}
        helpText={`Used for classification only: ${
          getHarnessesForProvider(classificationProvider).includes(harness)
            ? "these sessions run another provider"
            : `${getHarnessLabel(harness)} sessions don't run this provider`
        }. Classification uses ${withIndefiniteArticle(apiKeyCredentialName(classificationProvider))}; Default is the provider's default ${apiKeyCredentialName(classificationProvider)}.`}
        onChange={(selection) =>
          onChange(setProviderSelection(value, classificationProvider, selection))
        }
      />
    </div>
  );
}

/**
 * Selections to save for a level whose sessions run on `harness`: pins for providers the harness
 * does not run are dropped. The form keeps them while editing, so switching the harness back
 * restores them, but saved they would be invisible (the picker lists only providers the harness
 * runs) and the server revalidates every saved pin when the harness changes, so a stale one would
 * block the save with no control to clear it. The exception is an `api_key` pin for the
 * classification model's provider (`classificationOnlyPinProvider`), which classification uses and
 * the picker shows; a subscription pin for it is dropped, as classification ignores those.
 */
export function providerSelectionsForHarness(
  harness: HarnessId,
  selections: ModelProviderSelections,
  classificationModel?: string
): ModelProviderSelections {
  const classificationProvider = classificationOnlyPinProvider(harness, classificationModel);
  const next: ModelProviderSelections = {};
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = selections[provider];
    if (!selection) continue;
    if (
      getHarnessesForProvider(provider).includes(harness) ||
      (provider === classificationProvider && selection.mode === "api_key")
    ) {
      next[provider] = selection;
    }
  }
  return next;
}

/**
 * Saved form of a global level's selections: those the harness can use
 * (`providerSelectionsForHarness`), with none pinned omitted rather than stored as `{}`.
 */
export function savedProviderSelections(
  harness: HarnessId,
  selections: ModelProviderSelections,
  classificationModel?: string
): ModelProviderSelections | undefined {
  const saved = providerSelectionsForHarness(harness, selections, classificationModel);
  return Object.keys(saved).length > 0 ? saved : undefined;
}
