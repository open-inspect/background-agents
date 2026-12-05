/**
 * The Slack classification prompt, fitted to MAX_CLASSIFICATION_PROMPT_CHARS so a
 * large catalog never makes the classify route reject it.
 */

import type { Environment } from "@open-inspect/shared/types/environments";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import { MAX_CLASSIFICATION_PROMPT_CHARS } from "@open-inspect/shared/classification";
import type { ThreadContext } from "../types";
import { NO_REPOSITORY_TARGET_VALUE } from "../targets";
import type { TargetCatalog } from "./catalog";
import { buildRepoDescriptions } from "./repos";
import { buildEnvironmentDescriptions } from "./environments";

/** Room for the environments heading, which renders only when environments exist. */
const SECTION_HEADER_ALLOWANCE = 512;

const TRUNCATION_MARKER = " …[truncated]";

/** Cut `text` to at most `maxChars`, marking the cut. */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_MARKER.length) return text.slice(0, Math.max(0, maxChars));
  return text.slice(0, maxChars - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/** One target per line: the ID whole, then its details cut to fit `maxChars`. */
function compactLine(
  id: string,
  details: Array<string | null | undefined>,
  maxChars: number
): string {
  const head = `- **${id}**`;
  const text = details.filter(Boolean).join("; ");
  return text ? head + truncate(`: ${text}`, Math.max(0, maxChars - head.length)) : head;
}

interface TargetSections {
  repos: string;
  environments: string;
}

function fullSections(catalog: TargetCatalog): TargetSections {
  return {
    repos: buildRepoDescriptions(catalog.repos),
    environments: buildEnvironmentDescriptions(catalog.environments),
  };
}

function idOnlySections(catalog: TargetCatalog): TargetSections {
  return {
    repos:
      catalog.repos.length > 0
        ? catalog.repos.map((repo) => `- **${repo.id}**`).join("\n")
        : buildRepoDescriptions([]),
    environments: catalog.environments.map((env) => `- **${env.id}**`).join("\n"),
  };
}

/** Every target ID whole, with the room left shared evenly among their details. */
function compactSections(catalog: TargetCatalog, maxChars: number): TargetSections {
  const count = catalog.repos.length + catalog.environments.length;
  const perTarget = Math.floor((maxChars - count) / Math.max(1, count));
  return {
    repos:
      catalog.repos.length > 0
        ? catalog.repos
            .map((repo: RepoConfig) =>
              compactLine(
                repo.id,
                [
                  repo.description,
                  repo.aliases?.length ? `also known as ${repo.aliases.join(", ")}` : undefined,
                  repo.keywords?.length ? `keywords ${repo.keywords.join(", ")}` : undefined,
                ],
                perTarget
              )
            )
            .join("\n")
        : buildRepoDescriptions([]),
    environments: catalog.environments
      .map((env: Environment) =>
        compactLine(
          env.id,
          [
            `"${env.name}"`,
            env.description,
            `repositories ${env.repositories.map((r) => `${r.repoOwner}/${r.repoName}`).join(", ")}`,
          ],
          perTarget
        )
      )
      .join("\n"),
  };
}

function renderContext(context: ThreadContext | undefined): string {
  if (!context) return "";
  return `
## Context

**Channel**: ${context.channelName ? `#${context.channelName}` : context.channelId}
${context.channelDescription ? `**Channel Description**: ${context.channelDescription}` : ""}
${context.threadTs ? `**In Thread**: Yes` : "**In Thread**: No"}
${
  context.previousMessages?.length
    ? `**Previous Messages in Thread**:
${context.previousMessages.map((m) => `- ${m}`).join("\n")}`
    : ""
}`;
}

function render(message: string, sections: TargetSections, contextSection: string): string {
  const environmentSection = sections.environments
    ? `
## Available Environments

Environments are saved multi-repository workspaces. Prefer an environment over a
single repository when the message names it, or when the work spans several of
its repositories.
${sections.environments}
`
    : "";

  return `You are a target classifier for a coding agent. Your job is to determine which repository, environment, or repository-less sandbox a Slack message needs.

## Available Repositories
${sections.repos}
${environmentSection}

## No Repository Target

Use targetId "${NO_REPOSITORY_TARGET_VALUE}" when the task should run in an empty sandbox without cloning a repository.
Choose this target when the task does not require any available repository or environment. Include likely repository targets as alternatives when applicable.
${contextSection}

## User's Message
${message}

## Your Task

Analyze the message and context to determine which target the user needs.

Consider:
1. Explicit mentions of repository or environment names or aliases
2. Technical keywords that match repository technologies
3. File paths or code patterns mentioned
4. Channel associations (some channels are associated with specific repos)
5. Context from previous messages in the thread
6. Whether the task requires any repository at all

## Response Format

Respond with a JSON object with these fields:
- targetId: a repository "owner/name", an environment id ("env_…"), "${NO_REPOSITORY_TARGET_VALUE}", or null if unclear
- confidence: "high" | "medium" | "low"
- reasoning: brief explanation
- alternatives: other reasonable targets, especially whenever clarification may be required`;
}

/**
 * Build the classification prompt over the target catalog, within
 * MAX_CLASSIFICATION_PROMPT_CHARS. Every target ID is always listed. When the
 * prompt is too long, target details are shortened first; if the IDs alone still
 * leave no room, the thread context gives way (oldest messages first, then the
 * channel description), and the user's message is cut only as a last resort.
 */
export function buildClassificationPrompt(
  message: string,
  catalog: TargetCatalog,
  context?: ThreadContext
): string {
  const full = render(message, fullSections(catalog), renderContext(context));
  if (full.length <= MAX_CLASSIFICATION_PROMPT_CHARS) return full;

  // Make the message and context fit beside a bare list of target IDs.
  const ids = idOnlySections(catalog);
  const fits = (msg: string, ctx: ThreadContext | undefined) =>
    render(msg, ids, renderContext(ctx)).length <= MAX_CLASSIFICATION_PROMPT_CHARS;
  let ctx = context;
  if (ctx && !fits(message, ctx)) {
    const previous = [...(ctx.previousMessages ?? [])];
    while (previous.length > 0 && !fits(message, { ...ctx, previousMessages: previous })) {
      previous.shift();
    }
    ctx = { ...ctx, previousMessages: previous };
    if (!fits(message, ctx)) ctx = { ...ctx, channelDescription: undefined };
  }
  const contextSection = renderContext(ctx);
  let msg = message;
  const overflow = render(msg, ids, contextSection).length - MAX_CLASSIFICATION_PROMPT_CHARS;
  if (overflow > 0) msg = truncate(msg, Math.max(0, msg.length - overflow));

  // Then share what is left among the targets' details.
  const emptySections = { repos: "", environments: "" };
  const budget =
    MAX_CLASSIFICATION_PROMPT_CHARS - render(msg, emptySections, contextSection).length;
  const sectionsLength = (s: TargetSections) =>
    render(msg, s, contextSection).length - render(msg, emptySections, contextSection).length;
  for (const sections of [
    fullSections(catalog),
    compactSections(catalog, budget - SECTION_HEADER_ALLOWANCE),
  ]) {
    if (sectionsLength(sections) <= budget) return render(msg, sections, contextSection);
  }
  return render(msg, ids, contextSection);
}
