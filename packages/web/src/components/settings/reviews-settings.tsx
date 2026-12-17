"use client";

import Link from "next/link";
import { useEffect, useId, useState, type ReactNode } from "react";
import useSWR, { mutate } from "swr";
import { toast } from "sonner";
import {
  MAX_GITHUB_REVIEW_SKIPPED_BRANCH_PATTERNS,
  compileGitHubReviewBranchPattern,
  resolveGitHubReviewSettings,
  type GitHubGlobalConfig,
  type GitHubReviewSettings,
  type GitHubReviewTiming,
} from "@open-inspect/shared/types/integrations";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { IntegrationSettingsSkeleton } from "./integrations/integration-settings-skeleton";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ClockIcon } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export const GITHUB_GLOBAL_SETTINGS_KEY = "/api/integration-settings/github";
const GITHUB_INTEGRATION_HREF = "/settings/integrations/github";

/** Shown in the cost limit field when the limit is first turned on. */
const SUGGESTED_COST_LIMIT_USD = 10;

interface GlobalResponse {
  settings: GitHubGlobalConfig | null;
}

export const REVIEW_TIMING_OPTIONS: ReadonlyArray<{
  value: GitHubReviewTiming;
  label: string;
  description: string;
}> = [
  {
    value: "on_open",
    label: "When a pull request is opened",
    description: "Skips draft pull requests",
  },
  {
    value: "every_commit",
    label: "On every commit",
    description: "Includes draft pull requests",
  },
  {
    value: "every_commit_when_ready",
    label: "On every commit, only when Ready for review",
    description: "Also when a draft is marked ready",
  },
];

/** Parses the skipped branches field: one pattern per line, blank lines ignored. */
export function parseBranchPatterns(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Returns why the patterns cannot be saved, or null when they can. */
export function branchPatternsError(patterns: readonly string[]): string | null {
  if (patterns.length > MAX_GITHUB_REVIEW_SKIPPED_BRANCH_PATTERNS) {
    return `Use at most ${MAX_GITHUB_REVIEW_SKIPPED_BRANCH_PATTERNS} patterns.`;
  }
  const invalid = patterns.find((pattern) => compileGitHubReviewBranchPattern(pattern) === null);
  return invalid === undefined ? null : `"${invalid}" is not a valid regular expression.`;
}

/**
 * Reviews & Approvals: when the GitHub bot reviews pull requests on its own, how much it may spend
 * per pull request, and which branches it skips. Each control saves on its own.
 */
export function ReviewsSettings() {
  const { hasPermission } = useCurrentUserAuthorization();
  const canManage = hasPermission("integrations.manage");
  const { data, error, isLoading } = useSWR<GlobalResponse>(GITHUB_GLOBAL_SETTINGS_KEY);

  if (isLoading) return <IntegrationSettingsSkeleton />;

  if (error || !data) {
    return (
      <div role="alert" className="rounded-md border border-destructive/40 p-5 text-sm">
        Unable to load review settings. Refresh the page to try again.
      </div>
    );
  }

  return <ReviewsSettingsForm config={data.settings} canManage={canManage} />;
}

function ReviewsSettingsForm({
  config,
  canManage,
}: {
  config: GitHubGlobalConfig | null;
  canManage: boolean;
}) {
  const stored = config?.defaults?.reviews;
  const reviews = resolveGitHubReviewSettings(stored);
  const autoReviewOn = config?.defaults?.autoReviewOnOpen ?? true;
  const [saving, setSaving] = useState(false);

  /**
   * Writes the review settings into the GitHub bot's global settings. The endpoint replaces the
   * whole document, so every other GitHub setting is sent back unchanged.
   */
  const save = async (changes: GitHubReviewSettings): Promise<boolean> => {
    const next: GitHubGlobalConfig = {
      ...(config ?? {}),
      defaults: { ...config?.defaults, reviews: { ...stored, ...changes } },
    };
    setSaving(true);
    try {
      const res = await browserApiFetch(GITHUB_GLOBAL_SETTINGS_KEY, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        toast.error(body.error || "Failed to save review settings");
        return false;
      }
      await mutate(GITHUB_GLOBAL_SETTINGS_KEY);
      toast.success("Review settings saved.");
      return true;
    } catch {
      toast.error("Failed to save review settings");
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <h2 className="mb-1 text-xl font-semibold text-foreground">Reviews &amp; Approvals</h2>
      <p className="mb-6 text-sm text-muted-foreground">
        Automatically review pull requests with the GitHub bot. Reviews you request, from GitHub or
        with <code className="text-xs">/oi-review</code>, always run.
      </p>

      <fieldset disabled={!canManage || saving} className="min-w-0">
        <div className="divide-y divide-border-muted border-t border-border-muted">
          <TimingRow timing={reviews.timing} autoReviewOn={autoReviewOn} onSave={save} />
          <CostLimitRow costLimitUsd={reviews.costLimitUsd} onSave={save} />
          <SkippedBranchesRow patterns={reviews.skippedBranchPatterns} onSave={save} />
        </div>
      </fieldset>
    </div>
  );
}

function SettingRow({
  title,
  description,
  labelFor,
  children,
}: {
  title: string;
  description?: ReactNode;
  labelFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-3 py-5 sm:grid-cols-2 sm:gap-8">
      <div>
        <label htmlFor={labelFor} className="text-sm font-medium text-foreground">
          {title}
        </label>
        {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function TimingRow({
  timing,
  autoReviewOn,
  onSave,
}: {
  timing: GitHubReviewTiming;
  autoReviewOn: boolean;
  onSave: (changes: GitHubReviewSettings) => Promise<boolean>;
}) {
  const id = useId();
  return (
    <SettingRow title="Timing" labelFor={id}>
      <Select
        value={timing}
        onValueChange={(value: GitHubReviewTiming) => {
          if (value !== timing) void onSave({ timing: value });
        }}
      >
        <SelectTrigger
          id={id}
          density="compact"
          aria-label="Review timing"
          className="w-auto max-w-full gap-2 rounded-full"
        >
          <ClockIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
          <SelectValue>
            {REVIEW_TIMING_OPTIONS.find((option) => option.value === timing)?.label}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {REVIEW_TIMING_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              <span className="block">{option.label}</span>
              <span className="block text-xs text-muted-foreground">{option.description}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!autoReviewOn && (
        <p className="mt-2 text-xs text-muted-foreground">
          Automated reviews are off. Turn on <strong>Auto-review new PRs</strong> in{" "}
          <Link href={GITHUB_INTEGRATION_HREF} className="text-accent hover:underline">
            GitHub settings
          </Link>{" "}
          for timing to apply.
        </p>
      )}
    </SettingRow>
  );
}

function CostLimitRow({
  costLimitUsd,
  onSave,
}: {
  costLimitUsd: number | null;
  onSave: (changes: GitHubReviewSettings) => Promise<boolean>;
}) {
  const inputId = useId();
  const enabled = costLimitUsd !== null;
  const [draft, setDraft] = useState(formatUsd(costLimitUsd ?? SUGGESTED_COST_LIMIT_USD));
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(formatUsd(costLimitUsd ?? SUGGESTED_COST_LIMIT_USD));
    setError("");
  }, [costLimitUsd]);

  const commit = () => {
    const value = Number(draft.replace(/^\$/, "").trim());
    if (!Number.isFinite(value) || value <= 0) {
      setError("Enter an amount greater than $0.");
      return;
    }
    setError("");
    if (value !== costLimitUsd) void onSave({ costLimitUsd: value });
  };

  return (
    <SettingRow
      title="Cost limit"
      description="Pause automated reviews of a pull request once its reviews have cost this much"
      labelFor={inputId}
    >
      <div className="flex items-start gap-3">
        <Switch
          checked={enabled}
          aria-label="Limit review cost per pull request"
          className="mt-2"
          onCheckedChange={(checked) => {
            void onSave({
              costLimitUsd: checked ? Number(draft) || SUGGESTED_COST_LIMIT_USD : null,
            });
          }}
        />
        <div className="w-36">
          <label htmlFor={inputId} className="sr-only">
            Cost limit in US dollars
          </label>
          <div className="relative">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-muted-foreground">
              $
            </span>
            <Input
              id={inputId}
              inputMode="decimal"
              value={draft}
              disabled={!enabled}
              aria-invalid={error ? true : undefined}
              className="pl-6"
              onChange={(event) => setDraft(event.target.value)}
              onBlur={commit}
              onKeyDown={(event) => {
                if (event.key === "Enter") commit();
              }}
            />
          </div>
        </div>
      </div>
      {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
    </SettingRow>
  );
}

function SkippedBranchesRow({
  patterns,
  onSave,
}: {
  patterns: string[];
  onSave: (changes: GitHubReviewSettings) => Promise<boolean>;
}) {
  const id = useId();
  const saved = patterns.join("\n");
  const [text, setText] = useState(saved);
  const [error, setError] = useState("");

  useEffect(() => {
    setText(saved);
    setError("");
  }, [saved]);

  const commit = () => {
    const next = parseBranchPatterns(text);
    const problem = branchPatternsError(next);
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    if (next.join("\n") !== saved) void onSave({ skippedBranchPatterns: next });
  };

  return (
    <SettingRow
      title="Skipped branches"
      description={
        <>
          Skip automated reviews of pull requests from matching branches, and pass the{" "}
          <code>open-inspect/review</code> check on merge queue commits pushed to them, so a
          required check passes in a merge queue
        </>
      }
      labelFor={id}
    >
      <Textarea
        id={id}
        rows={3}
        value={text}
        placeholder="Branch patterns"
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-hint`}
        className="max-w-sm font-mono"
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
      />
      <p id={`${id}-hint`} className="mt-1 max-w-sm text-xs text-muted-foreground">
        One regular expression per line, such as <code>^gh-readonly-queue/</code> for merge queues
      </p>
      {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
    </SettingRow>
  );
}

/** Shows the stored amount exactly, so leaving the field unedited never rewrites it. */
function formatUsd(value: number): string {
  return String(value);
}
