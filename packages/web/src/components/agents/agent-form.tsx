"use client";

import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_INSTRUCTIONS_CHARS,
  MAX_AGENT_NAME_LENGTH,
  type Agent,
  type AgentInput,
} from "@open-inspect/shared/types/agents";
import { getModelDisplayName } from "@open-inspect/shared/models";
import { AgentAvatar } from "@/components/agents/agent-avatar";
import { MultiSelectField } from "@/components/agents/multi-select-field";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useEnabledModels } from "@/hooks/use-enabled-models";
import { useSkills } from "@/hooks/use-managed-skills";
import { useRepos } from "@/hooks/use-repos";

const PERSON_DEFAULT_MODEL = "__person_default__";
const MAX_UPLOAD_BYTES = MAX_AGENT_INSTRUCTIONS_CHARS * 4;

export interface AgentFormValues {
  name: string;
  description: string;
  instructions: string;
  skillIds: string[];
  /** Lowercase "owner/name" keys. */
  repositories: string[];
  model: string | null;
}

export function agentFormValues(agent?: Agent): AgentFormValues {
  return {
    name: agent?.name ?? "",
    description: agent?.description ?? "",
    instructions: agent?.instructions ?? "",
    skillIds: agent?.skillIds ?? [],
    repositories: (agent?.repositories ?? []).map(
      (repository) => `${repository.repoOwner}/${repository.repoName}`
    ),
    model: agent?.model ?? null,
  };
}

/** The request body for the form's values. Repository keys split on the last "/". */
export function agentInputFromValues(values: AgentFormValues, agent?: Agent): AgentInput {
  return {
    name: values.name.trim(),
    description: values.description.trim(),
    instructions: values.instructions,
    skillIds: values.skillIds,
    repositories: values.repositories.map((key) => {
      const slash = key.lastIndexOf("/");
      return { repoOwner: key.slice(0, slash), repoName: key.slice(slash + 1) };
    }),
    model: values.model,
    // Effort belongs to the model it was set for, so it is kept only while the model is.
    reasoningEffort: values.model && values.model === agent?.model ? agent.reasoningEffort : null,
  };
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

function Hint({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="px-1 text-xs text-muted-foreground">
      {children}
    </p>
  );
}

interface AgentFormProps {
  mode: "create" | "edit";
  agent?: Agent;
  submitting: boolean;
  error?: string;
  onSubmit: (input: AgentInput) => void;
  onCancel: () => void;
  /** Extra controls for the footer's left side, such as Delete. */
  footerStart?: ReactNode;
}

/** Create or edit a custom agent: identity, instructions, skills, repositories, and model. */
export function AgentForm({
  mode,
  agent,
  submitting,
  error,
  onSubmit,
  onCancel,
  footerStart,
}: AgentFormProps) {
  const ids = useId();
  const [values, setValues] = useState<AgentFormValues>(() => agentFormValues(agent));
  const [uploadError, setUploadError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const { skills, loading: skillsLoading } = useSkills();
  const { repos, loading: reposLoading } = useRepos();
  const { enabledModelOptions } = useEnabledModels();

  const set = <K extends keyof AgentFormValues>(key: K, value: AgentFormValues[K]) =>
    setValues((current) => ({ ...current, [key]: value }));

  const skillOptions = useMemo(() => {
    const known = skills.map((skill) => ({
      value: skill.id,
      label: skill.name,
      description: skill.enabled ? skill.description : `Disabled · ${skill.description}`,
    }));
    const knownIds = new Set(known.map((option) => option.value));
    // A skill deleted since the agent was saved stays visible so it can be removed.
    const missing = values.skillIds
      .filter((id) => !knownIds.has(id))
      .map((id) => ({ value: id, label: "Deleted skill", description: id }));
    return [...known, ...missing];
  }, [skills, values.skillIds]);

  const repositoryOptions = useMemo(() => {
    const known = repos.map((repo) => ({
      value: `${repo.owner}/${repo.name}`.toLowerCase(),
      label: repo.fullName,
      description: repo.description ?? undefined,
    }));
    const knownKeys = new Set(known.map((option) => option.value));
    const missing = values.repositories
      .filter((key) => !knownKeys.has(key))
      .map((key) => ({ value: key, label: key }));
    return [...known, ...missing];
  }, [repos, values.repositories]);

  const modelInOptions = enabledModelOptions.some((group) =>
    group.models.some((model) => model.id === values.model)
  );

  const handleUpload = async (file: File | undefined) => {
    setUploadError("");
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadError("That file is too large for agent instructions.");
      return;
    }
    const text = await file.text();
    if (text.length > MAX_AGENT_INSTRUCTIONS_CHARS) {
      setUploadError(
        `Instructions can be at most ${MAX_AGENT_INSTRUCTIONS_CHARS.toLocaleString()} characters.`
      );
      return;
    }
    set("instructions", text);
  };

  const canSubmit = values.name.trim().length > 0 && !submitting;

  return (
    <form
      className="flex h-full flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) onSubmit(agentInputFromValues(values, agent));
      }}
    >
      <div className="flex-1 overflow-y-auto px-4 py-8 sm:px-6">
        <div className="mx-auto max-w-xl space-y-8">
          <header className="space-y-1">
            <h1 className="text-2xl font-semibold text-foreground sm:text-3xl">
              {mode === "create" ? "New agent" : (agent?.name ?? "Edit agent")}
            </h1>
            <p className="text-sm text-muted-foreground">
              An agent for one job. Pick it when you start a session.
            </p>
          </header>

          {error && <ErrorBanner role="alert">{error}</ErrorBanner>}

          <div className="space-y-4">
            <div className="flex items-center gap-3">
              <AgentAvatar name={values.name} size="lg" />
              <label className="relative block flex-1">
                <span className="sr-only">Name</span>
                <Input
                  id={`${ids}-name`}
                  value={values.name}
                  onChange={(event) => set("name", event.target.value)}
                  placeholder="Name, e.g. Code Reviewer"
                  maxLength={MAX_AGENT_NAME_LENGTH}
                  required
                  autoFocus={mode === "create"}
                  className="h-11"
                  aria-label="Name"
                />
              </label>
            </div>
            <div className="space-y-1.5">
              <Input
                id={`${ids}-description`}
                value={values.description}
                onChange={(event) => set("description", event.target.value)}
                placeholder="Description"
                maxLength={MAX_AGENT_DESCRIPTION_LENGTH}
                className="h-11"
                aria-label="Description"
                aria-describedby={`${ids}-description-hint`}
              />
              <Hint id={`${ids}-description-hint`}>Shown wherever people choose an agent.</Hint>
            </div>
          </div>

          <Section title="Instructions">
            <div className="space-y-1.5">
              <Textarea
                id={`${ids}-instructions`}
                value={values.instructions}
                onChange={(event) => set("instructions", event.target.value)}
                placeholder="Review each PR for security issues and suggest fixes."
                maxLength={MAX_AGENT_INSTRUCTIONS_CHARS}
                className="min-h-32"
                aria-label="Instructions"
                aria-describedby={`${ids}-instructions-hint`}
              />
              <Hint id={`${ids}-instructions-hint`}>
                How the agent should work and what it should produce.
              </Hint>
            </div>
            <div>
              <input
                ref={fileInput}
                type="file"
                accept=".md,.markdown,.txt,text/markdown,text/plain"
                className="hidden"
                onChange={(event) => {
                  void handleUpload(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => fileInput.current?.click()}
              >
                Upload instructions
              </Button>
              {uploadError && <p className="mt-1 px-1 text-xs text-destructive">{uploadError}</p>}
            </div>
          </Section>

          <Section title="Skills">
            <div className="space-y-1.5">
              <MultiSelectField
                id={`${ids}-skills`}
                placeholder="Skills"
                searchPlaceholder="Search skills"
                emptyMessage="No skills found."
                options={skillOptions}
                value={values.skillIds}
                onChange={(next) => set("skillIds", next)}
                loading={skillsLoading}
              />
              <Hint>Available in every session this agent runs.</Hint>
            </div>
          </Section>

          <Section title="Repositories">
            <div className="space-y-1.5">
              <MultiSelectField
                id={`${ids}-repositories`}
                placeholder="Repositories"
                searchPlaceholder="Search repositories"
                emptyMessage="No repositories found."
                options={repositoryOptions}
                value={values.repositories}
                onChange={(next) => set("repositories", next)}
                loading={reposLoading}
              />
              <Hint>Repositories the agent can work in. Leave empty to allow any.</Hint>
            </div>
          </Section>

          <Section title="Model">
            <div className="space-y-1.5">
              <Select
                value={values.model ?? PERSON_DEFAULT_MODEL}
                onValueChange={(next) => set("model", next === PERSON_DEFAULT_MODEL ? null : next)}
              >
                <SelectTrigger
                  aria-label="Model"
                  className="h-8 w-auto gap-1 rounded-full border-0 bg-muted px-3 text-sm font-medium"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={PERSON_DEFAULT_MODEL}>Each person’s default</SelectItem>
                  {values.model && !modelInOptions && (
                    <SelectItem value={values.model}>
                      {getModelDisplayName(values.model)}
                    </SelectItem>
                  )}
                  {enabledModelOptions.map((group) => (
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
              <Hint>
                {values.model
                  ? "Sessions with this agent use this model unless the person picks another."
                  : "Uses the default model of whoever starts the session."}
              </Hint>
            </div>
          </Section>
        </div>
      </div>

      <footer className="shrink-0 border-t border-border-muted bg-background px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-xl items-center justify-between gap-2">
          <div>{footerStart}</div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitting
                ? mode === "create"
                  ? "Creating…"
                  : "Saving…"
                : mode === "create"
                  ? "Create agent"
                  : "Save changes"}
            </Button>
          </div>
        </div>
      </footer>
    </form>
  );
}
