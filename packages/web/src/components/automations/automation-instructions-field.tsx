"use client";

import type { AutomationTriggerType } from "@open-inspect/shared/triggers";
import {
  AUTOMATION_CONTEXT_VARIABLE,
  MAX_AUTOMATION_INSTRUCTIONS_LENGTH,
} from "@open-inspect/shared/types/automations";
import { Textarea } from "@/components/ui/textarea";
import { FieldDescription } from "./automation-form-field";

const INSTRUCTIONS_WARNING_THRESHOLD = Math.floor(MAX_AUTOMATION_INSTRUCTIONS_LENGTH * 0.9);

const INSTRUCTION_PLACEHOLDERS: Partial<Record<AutomationTriggerType, string>> = {
  sentry:
    "Investigate this Sentry error. Find the root cause in the codebase, then open a PR with a fix.",
  github_event:
    "Review this pull request and provide feedback. Check for code quality issues, potential bugs, and suggest improvements.",
};

const GITHUB_COMMAND_PLACEHOLDER =
  "Review the pull request this comment is on. Focus on security and correctness, and post your findings as a review on the pull request.";

interface AutomationInstructionsFieldProps {
  value: string;
  triggerType: AutomationTriggerType;
  /** The trigger is a GitHub command, whose runs start from a comment rather than an event. */
  githubCommand?: boolean;
  onChange: (value: string) => void;
}

export function AutomationInstructionsField({
  value,
  triggerType,
  githubCommand = false,
  onChange,
}: AutomationInstructionsFieldProps) {
  const placeholder = githubCommand
    ? GITHUB_COMMAND_PLACEHOLDER
    : (INSTRUCTION_PLACEHOLDERS[triggerType] ?? "What should this automation do?");
  const eventDriven = triggerType !== "schedule" && triggerType !== "manual";

  const counterTone =
    value.length >= MAX_AUTOMATION_INSTRUCTIONS_LENGTH
      ? "text-destructive"
      : value.length >= INSTRUCTIONS_WARNING_THRESHOLD
        ? "text-warning"
        : "text-muted-foreground";

  return (
    <section aria-labelledby="automation-instructions-label" className="space-y-3">
      <h2 id="automation-instructions-label" className="text-lg font-medium text-foreground">
        <label htmlFor="automation-instructions">Prompt</label>
      </h2>
      <div className="space-y-1">
        <Textarea
          id="automation-instructions"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          maxLength={MAX_AUTOMATION_INSTRUCTIONS_LENGTH}
          required
          rows={10}
          aria-describedby="instructions-hint instructions-counter"
          className="resize-y"
        />
        <div className="flex items-start justify-between gap-4">
          <FieldDescription className="mt-0">
            <span id="instructions-hint">
              {eventDriven ? (
                <>
                  A summary of the triggering event is added after the prompt. Put{" "}
                  <code className="rounded-sm bg-muted px-1 font-mono">
                    {AUTOMATION_CONTEXT_VARIABLE}
                  </code>{" "}
                  where you want it instead.
                </>
              ) : (
                <>
                  Use{" "}
                  <code className="rounded-sm bg-muted px-1 font-mono">
                    {AUTOMATION_CONTEXT_VARIABLE}
                  </code>{" "}
                  to place event details in the prompt; runs started without an event leave it out.
                </>
              )}
            </span>
          </FieldDescription>
          <div
            id="instructions-counter"
            aria-live="polite"
            className={`shrink-0 text-xs ${counterTone}`}
          >
            {value.length >= MAX_AUTOMATION_INSTRUCTIONS_LENGTH ? (
              <span>Maximum length reached. </span>
            ) : null}
            {value.length.toLocaleString()} / {MAX_AUTOMATION_INSTRUCTIONS_LENGTH.toLocaleString()}
          </div>
        </div>
      </div>
    </section>
  );
}
