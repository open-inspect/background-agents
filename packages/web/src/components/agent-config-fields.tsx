"use client";

import type { ReactNode } from "react";
import {
  DEFAULT_HARNESS,
  getHarnessLabel,
  getHarnessReasoningConfig,
  isValidHarness,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { AuthProviderSelect } from "@/components/auth-provider-select";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  chooseAgentHarness,
  chooseAgentModel,
  chooseAuthConnection,
  clearAuthConnection,
  resolveAgentConfig,
  type AgentConfigContext,
  type AgentSelection,
} from "@/lib/auth-connections";
import { formatModelName } from "@/lib/format";

const MODEL_DEFAULT_VALUE = "__model_default__";
const INHERIT_HARNESS_VALUE = "__inherit__";

/** What changed, so a level that inherits can tell choosing a connection from clearing it. */
export type AgentConfigChange = "provider" | "provider-cleared" | "harness" | "model" | "effort";

interface AgentConfigFieldsProps {
  /** Prefix of the field ids; the agent harness select is `${idPrefix}-harness`. */
  idPrefix: string;
  selection: AgentSelection;
  context: AgentConfigContext;
  onChange: (next: AgentSelection, change: AgentConfigChange) => void;
  /**
   * `global`: the one level that decides; choosing no provider means the system default.
   * `override`: a level below, where choosing no provider, or no harness, inherits.
   */
  variant: "global" | "override";
  /** The harness an override inherits; offered as the "inherit" harness when it fits. */
  inheritedHarness?: HarnessId;
  connectionsLoading?: boolean;
  modelsLoading?: boolean;
  disabled?: boolean;
  /** Models and efforts can be left unset when the harness allows (Slack has no effort). */
  showEffort?: boolean;
  /** Where the fields sit: stacked, labelled, with room for help text, or one compact row. */
  layout?: "stack" | "compact";
  providerHelp?: ReactNode;
  harnessHelp?: ReactNode;
  modelHelp?: ReactNode;
}

const UNSET_PROVIDER_LABEL = {
  global: "System default",
  override: "Use global settings",
} as const;

function Field({
  label,
  htmlFor,
  help,
  helpId,
  layout,
  children,
}: {
  label: string;
  htmlFor?: string;
  help?: ReactNode;
  helpId?: string;
  layout: "stack" | "compact";
  children: ReactNode;
}) {
  if (layout === "compact") return <>{children}</>;
  return (
    <div className="mb-4">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-foreground mb-1">
        {label}
      </label>
      {children}
      {help && (
        <div id={helpId} className="text-xs text-muted-foreground mt-1">
          {help}
        </div>
      )}
    </div>
  );
}

/**
 * The agent configuration of an integration or automation level, provider first. Choosing the
 * authentication provider decides which agent harnesses can run on it, which of its models they
 * offer, and so which reasoning efforts apply; changing one keeps the rest consistent. Until a
 * provider is chosen, the level uses the system default (global) or inherits (override), and only
 * the provider choice is shown.
 */
export function AgentConfigFields({
  idPrefix,
  selection,
  context,
  onChange,
  variant,
  inheritedHarness,
  connectionsLoading = false,
  modelsLoading = false,
  disabled = false,
  showEffort = true,
  layout = "stack",
  providerHelp,
  harnessHelp,
  modelHelp,
}: AgentConfigFieldsProps) {
  const compact = layout === "compact";
  const density = compact ? "compact" : undefined;
  const contextWithInherited: AgentConfigContext = { ...context, inheritedHarness };
  const view = resolveAgentConfig(selection, contextWithInherited);
  const reasoningConfig = selection.model
    ? getHarnessReasoningConfig(view.harness, selection.model)
    : undefined;
  const efforts = reasoningConfig?.efforts ?? [];
  const modelListed = view.modelOptions.some((group) =>
    group.models.some((model) => model.id === selection.model)
  );
  const inheritHarnessFits =
    variant === "override" &&
    inheritedHarness !== undefined &&
    view.harnessOptions.includes(inheritedHarness);
  const harnessValue =
    selection.harness ?? (inheritHarnessFits ? INHERIT_HARNESS_VALUE : view.harness);
  const labels =
    variant === "override"
      ? { model: "Model", effort: "Reasoning effort" }
      : { model: "Default model", effort: "Default reasoning effort" };

  return (
    <>
      <Field
        label="Authentication provider"
        htmlFor={`${idPrefix}-auth-provider`}
        help={providerHelp}
        layout={layout}
      >
        <AuthProviderSelect
          id={`${idPrefix}-auth-provider`}
          connections={view.connections}
          value={view.connection}
          unsetLabel={UNSET_PROVIDER_LABEL[variant]}
          disabled={disabled || connectionsLoading}
          className={compact ? "w-full" : "w-full sm:w-96"}
          density={density}
          onChange={(connection) =>
            connection
              ? onChange(
                  chooseAuthConnection(selection, connection, contextWithInherited),
                  "provider"
                )
              : onChange(
                  {
                    ...clearAuthConnection(selection, contextWithInherited),
                    harness: variant === "override" ? undefined : DEFAULT_HARNESS,
                  },
                  "provider-cleared"
                )
          }
        />
      </Field>

      {view.provider && (
        <>
          <Field
            label="Agent harness"
            htmlFor={`${idPrefix}-harness`}
            help={harnessHelp}
            helpId={`${idPrefix}-harness-help`}
            layout={layout}
          >
            <Select
              disabled={disabled}
              value={harnessValue}
              onValueChange={(next) => {
                if (next === INHERIT_HARNESS_VALUE) {
                  onChange(
                    chooseAgentHarness(selection, undefined, contextWithInherited),
                    "harness"
                  );
                } else if (isValidHarness(next)) {
                  onChange(chooseAgentHarness(selection, next, contextWithInherited), "harness");
                }
              }}
            >
              <SelectTrigger
                id={`${idPrefix}-harness`}
                density={density}
                className={compact ? undefined : "w-full sm:w-96"}
                aria-label="Agent harness"
                aria-describedby={harnessHelp && !compact ? `${idPrefix}-harness-help` : undefined}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {inheritHarnessFits && inheritedHarness && (
                  <SelectItem value={INHERIT_HARNESS_VALUE}>
                    Inherit ({getHarnessLabel(inheritedHarness)})
                  </SelectItem>
                )}
                {view.harnessOptions.map((harness) => (
                  <SelectItem key={harness} value={harness}>
                    {getHarnessLabel(harness)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Field label={labels.model} help={modelHelp} layout={layout}>
            <Select
              disabled={disabled || modelsLoading}
              value={selection.model}
              onValueChange={(model) =>
                onChange(chooseAgentModel(selection, model, contextWithInherited), "model")
              }
            >
              <SelectTrigger
                id={`${idPrefix}-model`}
                density={density}
                className={compact ? undefined : "w-full sm:w-96"}
                aria-label={labels.model}
              >
                <SelectValue placeholder="Choose a model" />
              </SelectTrigger>
              <SelectContent>
                {selection.model && !modelListed && (
                  <SelectItem value={selection.model} disabled>
                    {formatModelName(selection.model)}
                  </SelectItem>
                )}
                {view.modelOptions.map((group) => (
                  <SelectGroup key={group.category}>
                    <SelectLabel>{group.category}</SelectLabel>
                    {group.models.map((model) => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </Field>

          {showEffort && (
            <Field label={labels.effort} layout={layout}>
              <Select
                disabled={disabled || !reasoningConfig}
                value={selection.reasoningEffort || MODEL_DEFAULT_VALUE}
                onValueChange={(effort) =>
                  onChange(
                    {
                      ...selection,
                      reasoningEffort: effort === MODEL_DEFAULT_VALUE ? "" : effort,
                    },
                    "effort"
                  )
                }
              >
                <SelectTrigger
                  id={`${idPrefix}-effort`}
                  density={density}
                  className={compact ? undefined : "w-full sm:w-96"}
                  aria-label={labels.effort}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={MODEL_DEFAULT_VALUE}>Use model default</SelectItem>
                  {selection.reasoningEffort &&
                    !efforts.some((e) => e === selection.reasoningEffort) && (
                      <SelectItem value={selection.reasoningEffort} disabled>
                        {selection.reasoningEffort}
                      </SelectItem>
                    )}
                  {efforts.map((effort) => (
                    <SelectItem key={effort} value={effort}>
                      {effort}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
        </>
      )}
    </>
  );
}
