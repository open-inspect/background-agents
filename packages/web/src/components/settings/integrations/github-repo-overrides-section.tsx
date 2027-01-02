"use client";

import { useId, useState } from "react";
import { mutate } from "swr";
import { toast } from "sonner";
import {
  encodeRepositoryPathSegments,
  parseRepositoryFullName,
  type EnrichedRepository,
  type GitHubAutofixSettings,
  type GitHubBotSettings,
  type ResolvedGitHubAutofixSettings,
} from "@open-inspect/shared";
import { getValidModelOrDefault, type ModelCategory } from "@open-inspect/shared/models";
import {
  DEFAULT_HARNESS,
  checkHarnessCompatibility,
  getHarnessCapabilities,
  isRecognizedReasoningEffort,
  getHarnessLabel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import type { ModelProviderSelections } from "@open-inspect/shared/types/provider-accounts";
import { isUnusableDefaultModel } from "@/lib/session-harness";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import { useAgentConfigContext } from "@/hooks/use-auth-connections";
import { AgentConfigFields, type AgentConfigChange } from "@/components/agent-config-fields";
import { UNCONNECTED_DEFAULT_CONSEQUENCE } from "@/components/model-provider-connection-notice";
import type { AgentSelection } from "@/lib/auth-connections";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { GitHubAutofixSettingsFields } from "./github-autofix-settings-fields";
import { GitHubAutoReviewDeprecationNotice } from "./github-auto-review-deprecation-notice";
import { AddRepositoryOverride } from "../add-repository-override";
import { providerSelectionsForHarness } from "./integration-provider-auth-fields";

const REPO_SETTINGS_KEY = "/api/integration-settings/github/repos";

export interface RepoSettingsEntry {
  repo: string;
  settings: GitHubBotSettings;
}

export function RepoOverridesSection({
  overrides,
  availableRepos,
  enabledModelOptions,
  providerConnections,
  defaultAutoReviewOnOpen,
  defaultAutofix,
  defaultHarness,
  defaultModel,
  defaultReasoningEffort,
  defaultProviderSelections,
}: {
  overrides: RepoSettingsEntry[];
  availableRepos: EnrichedRepository[];
  /** Every enabled model; pickers filter them by harness and provider connection. */
  enabledModelOptions: ModelCategory[];
  providerConnections?: readonly ProviderConnection[];
  defaultAutoReviewOnOpen: boolean;
  defaultAutofix: ResolvedGitHubAutofixSettings;
  /** The inherited global harness filters the model picker. */
  defaultHarness: HarnessId | null;
  defaultModel: string | undefined;
  defaultReasoningEffort: string | undefined;
  defaultProviderSelections: ModelProviderSelections | undefined;
}) {
  const [addingRepo, setAddingRepo] = useState("");

  const overriddenRepos = new Set(overrides.map((o) => o.repo));
  const availableForOverride = availableRepos.filter(
    (r) => !overriddenRepos.has(r.fullName.toLowerCase())
  );

  const handleAdd = async () => {
    if (!addingRepo) return;
    const repository = parseRepositoryFullName(addingRepo);
    if (!repository) return;

    try {
      const res = await browserApiFetch(
        `${REPO_SETTINGS_KEY}/${encodeRepositoryPathSegments(repository)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ settings: {} }),
        }
      );

      if (res.ok) {
        mutate(REPO_SETTINGS_KEY);
        setAddingRepo("");
        toast.success("Override added.");
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to add override");
      }
    } catch {
      toast.error("Failed to add override");
    }
  };

  return (
    <div>
      {overrides.length > 0 ? (
        <div className="space-y-2 mb-4">
          {overrides.map((entry) => (
            <RepoOverrideRow
              key={entry.repo}
              entry={entry}
              enabledModelOptions={enabledModelOptions}
              providerConnections={providerConnections}
              defaultAutoReviewOnOpen={defaultAutoReviewOnOpen}
              defaultAutofix={defaultAutofix}
              defaultHarness={defaultHarness}
              defaultModel={defaultModel}
              defaultReasoningEffort={defaultReasoningEffort}
              defaultProviderSelections={defaultProviderSelections}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground mb-4">
          No repository overrides yet. Add one to customize model behavior per repo.
        </p>
      )}

      <AddRepositoryOverride
        repositories={availableForOverride}
        value={addingRepo}
        onValueChange={setAddingRepo}
        onAdd={handleAdd}
      />
    </div>
  );
}

function RepoOverrideRow({
  entry,
  enabledModelOptions,
  providerConnections,
  defaultAutoReviewOnOpen,
  defaultAutofix,
  defaultHarness,
  defaultModel,
  defaultReasoningEffort,
  defaultProviderSelections,
}: {
  entry: RepoSettingsEntry;
  enabledModelOptions: ModelCategory[];
  providerConnections?: readonly ProviderConnection[];
  defaultAutoReviewOnOpen: boolean;
  defaultAutofix: ResolvedGitHubAutofixSettings;
  defaultHarness: HarnessId | null;
  defaultModel: string | undefined;
  defaultReasoningEffort: string | undefined;
  defaultProviderSelections: ModelProviderSelections | undefined;
}) {
  const autoReviewNoticeId = useId();
  const { context, connectionsLoading } = useAgentConfigContext({
    enabledModelOptions,
    providerConnections,
  });
  const [model, setModel] = useState(entry.settings.model ?? "");
  const [effort, setEffort] = useState(entry.settings.reasoningEffort ?? "");
  const [harness, setHarness] = useState<HarnessId | undefined>(entry.settings.harness);
  // A repository's selections replace the global ones as a whole, so they are inherited or
  // overridden together, like the other per-repository settings. A legacy override with a model
  // but no selections keeps saving without them.
  const [authOverride, setAuthOverride] = useState(entry.settings.providerSelections !== undefined);
  const [providerSelections, setProviderSelections] = useState<ModelProviderSelections>(
    entry.settings.providerSelections ?? {}
  );
  const [triggerUserMode, setTriggerUserMode] = useState<"global" | "override">(
    entry.settings.allowedTriggerUsers !== undefined ? "override" : "global"
  );
  const [allowedTriggerUsers, setAllowedTriggerUsers] = useState<string[]>(
    entry.settings.allowedTriggerUsers ?? []
  );
  const [codeReviewMode, setCodeReviewMode] = useState<"global" | "override">(
    entry.settings.codeReviewInstructions !== undefined ? "override" : "global"
  );
  const [codeReviewInstructions, setCodeReviewInstructions] = useState(
    entry.settings.codeReviewInstructions ?? ""
  );
  const [commentActionMode, setCommentActionMode] = useState<"global" | "override">(
    entry.settings.commentActionInstructions !== undefined ? "override" : "global"
  );
  const [commentActionInstructions, setCommentActionInstructions] = useState(
    entry.settings.commentActionInstructions ?? ""
  );
  const [autoReviewMode, setAutoReviewMode] = useState<"global" | "override">(
    entry.settings.autoReviewOnOpen !== undefined ? "override" : "global"
  );
  const [autoReviewOnOpen, setAutoReviewOnOpen] = useState(
    entry.settings.autoReviewOnOpen ?? defaultAutoReviewOnOpen
  );
  const [autofixMode, setAutofixMode] = useState<"global" | "override">(
    entry.settings.autofix === undefined ? "global" : "override"
  );
  const [autofixOverrides, setAutofixOverrides] = useState<GitHubAutofixSettings>(
    entry.settings.autofix ?? {}
  );
  const autofix: ResolvedGitHubAutofixSettings = {
    ...defaultAutofix,
    ...autofixOverrides,
  };
  const [newUsername, setNewUsername] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  // Only explicit settings block saves; effective cross-level mismatches are
  // shown here and refused at launch.
  const effectiveHarness: HarnessId = harness ?? defaultHarness ?? DEFAULT_HARNESS;
  const effectiveModel = model || defaultModel;
  const effectiveEffort = effort || defaultReasoningEffort;
  const harnessNeedsModel =
    harness !== undefined && getHarnessCapabilities(harness).modelFamilies !== "any";
  const invalidModelSelection =
    (harnessNeedsModel && !model) || isUnusableDefaultModel(harness, model);
  const runnableModel = getValidModelOrDefault(effectiveModel);
  const mismatch = effectiveModel
    ? checkHarnessCompatibility(
        effectiveHarness,
        runnableModel,
        undefined,
        effectiveEffort && isRecognizedReasoningEffort(runnableModel, effectiveEffort)
          ? effectiveEffort
          : undefined,
        providerConnections
      )
    : null;

  const selection: AgentSelection = {
    harness,
    model,
    reasoningEffort: effort,
    providerSelections,
  };

  const handleAgentChange = (next: AgentSelection, change: AgentConfigChange) => {
    setHarness(next.harness);
    setModel(next.model);
    setEffort(next.reasoningEffort);
    setProviderSelections(next.providerSelections);
    if (change === "provider") setAuthOverride(true);
    if (change === "provider-cleared") setAuthOverride(false);
    setDirty(true);
  };

  const handleAgentReset = () => {
    setHarness(undefined);
    setModel("");
    setEffort("");
    setProviderSelections({});
    setAuthOverride(false);
    setDirty(true);
  };

  const handleAutoReviewModeChange = (newMode: "global" | "override") => {
    setAutoReviewMode(newMode);
    if (newMode === "override" && entry.settings.autoReviewOnOpen === undefined) {
      setAutoReviewOnOpen(defaultAutoReviewOnOpen);
    }
    setDirty(true);
  };

  const handleSave = async () => {
    if (invalidModelSelection) return;
    const repository = parseRepositoryFullName(entry.repo);
    if (!repository) return;
    setSaving(true);
    const settings: GitHubBotSettings = {};
    if (model) settings.model = model;
    if (effort) settings.reasoningEffort = effort;
    if (harness) settings.harness = harness;
    if (triggerUserMode === "override") settings.allowedTriggerUsers = allowedTriggerUsers;
    // Not editable per repository here; keep a value set through the API.
    if (entry.settings.additionalTriggerUsers !== undefined) {
      settings.additionalTriggerUsers = entry.settings.additionalTriggerUsers;
    }
    if (codeReviewMode === "override") settings.codeReviewInstructions = codeReviewInstructions;
    if (commentActionMode === "override")
      settings.commentActionInstructions = commentActionInstructions;
    if (autoReviewMode === "override") settings.autoReviewOnOpen = autoReviewOnOpen;
    if (autofixMode === "override") settings.autofix = autofixOverrides;
    if (authOverride)
      settings.providerSelections = providerSelectionsForHarness(
        effectiveHarness,
        providerSelections
      );

    try {
      const res = await browserApiFetch(
        `${REPO_SETTINGS_KEY}/${encodeRepositoryPathSegments(repository)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ settings }),
        }
      );

      if (res.ok) {
        mutate(REPO_SETTINGS_KEY);
        setDirty(false);
        toast.success(`Override for ${entry.repo} saved.`);
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to save override");
      }
    } catch {
      toast.error("Failed to save override");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    const repository = parseRepositoryFullName(entry.repo);
    if (!repository) return;

    try {
      const res = await browserApiFetch(
        `${REPO_SETTINGS_KEY}/${encodeRepositoryPathSegments(repository)}`,
        {
          method: "DELETE",
        }
      );

      if (res.ok) {
        mutate(REPO_SETTINGS_KEY);
        toast.success(`Override for ${entry.repo} removed.`);
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to delete override");
      }
    } catch {
      toast.error("Failed to delete override");
    }
  };

  const addRepoUsername = () => {
    const trimmed = newUsername.trim().toLowerCase();
    if (trimmed && !allowedTriggerUsers.includes(trimmed)) {
      setAllowedTriggerUsers((prev) => [...prev, trimmed]);
      setNewUsername("");
      setDirty(true);
    }
  };

  return (
    <div className="px-4 py-3 border border-border rounded-sm space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-foreground min-w-[180px] truncate">
          {entry.repo}
        </span>

        <div className="grid min-w-[280px] flex-1 grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-2">
          <AgentConfigFields
            idPrefix={`github-repo-${entry.repo}`}
            variant="override"
            layout="compact"
            selection={selection}
            context={context}
            inheritedHarness={defaultHarness ?? DEFAULT_HARNESS}
            inheritedModel={getValidModelOrDefault(defaultModel)}
            authOverride={authOverride}
            inheritedProviderSelections={defaultProviderSelections ?? {}}
            onReset={handleAgentReset}
            connectionsLoading={connectionsLoading}
            disabled={saving}
            onChange={handleAgentChange}
          />
        </div>

        <Button size="sm" onClick={handleSave} disabled={saving || !dirty || invalidModelSelection}>
          {saving ? "..." : "Save"}
        </Button>

        <Button variant="destructive" size="sm" onClick={handleDelete}>
          Remove
        </Button>
      </div>

      {invalidModelSelection && (
        <p className="text-xs text-destructive">
          Choose a default model {getHarnessLabel(effectiveHarness)} can run for this repository.
          {harnessNeedsModel &&
            " An explicit restricted harness requires a model at the same level."}
        </p>
      )}
      {!invalidModelSelection && mismatch && (
        <p className="text-xs text-warning">
          {mismatch.message}{" "}
          {mismatch.code === "provider_not_connected"
            ? UNCONNECTED_DEFAULT_CONSEQUENCE
            : "Sessions using this default model will be refused. Choose a compatible model or change the integration harness."}
        </p>
      )}

      <div>
        <p className="text-xs font-medium text-muted-foreground mb-1">
          Auto-review new PRs
          <span className="text-warning ml-2">Deprecated</span>
        </p>
        <div className="flex items-center gap-2 mb-1">
          <Select value={autoReviewMode} onValueChange={handleAutoReviewModeChange}>
            <SelectTrigger density="compact" className="w-48" aria-describedby={autoReviewNoticeId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">Use global default</SelectItem>
              <SelectItem value="override">Override for this repo</SelectItem>
            </SelectContent>
          </Select>
          {autoReviewMode === "override" && (
            <label className="flex items-center gap-2 text-xs text-foreground">
              <Switch
                aria-describedby={autoReviewNoticeId}
                checked={autoReviewOnOpen}
                onCheckedChange={(checked) => {
                  setAutoReviewOnOpen(checked);
                  setDirty(true);
                }}
              />
              <span>{autoReviewOnOpen ? "Enabled" : "Disabled"}</span>
            </label>
          )}
        </div>
        <GitHubAutoReviewDeprecationNotice id={autoReviewNoticeId} />
      </div>

      <div>
        <p className="text-xs font-medium text-muted-foreground mb-1">PR Feedback Autofix</p>
        <div className="flex items-center gap-2 mb-2">
          <Select
            value={autofixMode}
            onValueChange={(value: "global" | "override") => {
              setAutofixMode(value);
              if (value === "override" && entry.settings.autofix === undefined) {
                setAutofixOverrides({});
              }
              setDirty(true);
            }}
          >
            <SelectTrigger density="compact" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">Use global default</SelectItem>
              <SelectItem value="override">Override for this repo</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {autofixMode === "override" && (
          <GitHubAutofixSettingsFields
            value={autofix}
            compact
            onDirty={() => setDirty(true)}
            onChange={(value, changedKey) => {
              setAutofixOverrides((current) => ({
                ...current,
                [changedKey]: value[changedKey],
              }));
              setDirty(true);
            }}
          />
        )}
      </div>

      <div>
        <p className="text-xs font-medium text-muted-foreground mb-1">Allowed Trigger Users</p>
        <div className="flex items-center gap-2 mb-1">
          <Select
            value={triggerUserMode}
            onValueChange={(v: "global" | "override") => {
              setTriggerUserMode(v);
              setDirty(true);
            }}
          >
            <SelectTrigger density="compact" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">Use global default</SelectItem>
              <SelectItem value="override">Override for this repo</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {triggerUserMode === "override" && (
          <>
            <div className="flex items-center gap-2 mb-1">
              <Input
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addRepoUsername();
                  }
                }}
                placeholder="GitHub username"
                className="flex-1 h-auto px-2 py-1 text-xs"
              />
              <Button size="sm" onClick={addRepoUsername} disabled={!newUsername.trim()}>
                Add
              </Button>
            </div>

            {allowedTriggerUsers.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {allowedTriggerUsers.map((user) => (
                  <span
                    key={user}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs bg-muted text-foreground rounded-sm border border-border"
                  >
                    {user}
                    <button
                      type="button"
                      onClick={() => {
                        setAllowedTriggerUsers((prev) => prev.filter((u) => u !== user));
                        setDirty(true);
                      }}
                      className="text-muted-foreground hover:text-foreground ml-0.5"
                      aria-label={`Remove ${user}`}
                    >
                      &times;
                    </button>
                  </span>
                ))}
              </div>
            )}

            {allowedTriggerUsers.length === 0 && (
              <p className="text-xs text-warning">
                No users configured. The bot will not respond to any manual triggers for this repo.
              </p>
            )}
          </>
        )}
      </div>

      <div>
        <p className="text-xs font-medium text-muted-foreground mb-1">Code Review Instructions</p>
        <div className="flex items-center gap-2 mb-1">
          <Select
            value={codeReviewMode}
            onValueChange={(v: "global" | "override") => {
              setCodeReviewMode(v);
              setDirty(true);
            }}
          >
            <SelectTrigger density="compact" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">Use global default</SelectItem>
              <SelectItem value="override">Override for this repo</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {codeReviewMode === "override" && (
          <Textarea
            value={codeReviewInstructions}
            onChange={(e) => {
              setCodeReviewInstructions(e.target.value);
              setDirty(true);
            }}
            rows={2}
            placeholder="Custom review instructions for this repo..."
            className="px-2 py-1 text-xs resize-y"
          />
        )}
      </div>

      <div>
        <p className="text-xs font-medium text-muted-foreground mb-1">
          Comment Action Instructions
        </p>
        <div className="flex items-center gap-2 mb-1">
          <Select
            value={commentActionMode}
            onValueChange={(v: "global" | "override") => {
              setCommentActionMode(v);
              setDirty(true);
            }}
          >
            <SelectTrigger density="compact" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">Use global default</SelectItem>
              <SelectItem value="override">Override for this repo</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {commentActionMode === "override" && (
          <Textarea
            value={commentActionInstructions}
            onChange={(e) => {
              setCommentActionInstructions(e.target.value);
              setDirty(true);
            }}
            rows={2}
            placeholder="Custom comment action instructions for this repo..."
            className="px-2 py-1 text-xs resize-y"
          />
        )}
      </div>
    </div>
  );
}
