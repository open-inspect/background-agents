/**
 * CI and review signals for pull requests. A separate normalization path from
 * `normalizeGitHubEvent`: automation matching never sees these events, and the
 * control plane only acts on them for pull requests that belong to a session.
 */

import { z } from "zod";
import type { PullRequestCiState } from "../../types/artifacts";

const prRefSchema = z.object({ repo: z.object({ id: z.number() }).nullable().optional() });

/** Entry of `check_suite.pull_requests[]` / `workflow_run.pull_requests[]`. */
const associatedPullRequestSchema = z.object({
  number: z.number(),
  head: prRefSchema.optional(),
  base: prRefSchema.optional(),
});

const repositorySchema = z.object({
  id: z.number(),
  name: z.string(),
  owner: z.object({ login: z.string() }),
});

const checkSuiteSignalEventSchema = z.object({
  action: z.enum(["requested", "rerequested", "completed"]),
  repository: repositorySchema,
  check_suite: z.object({
    id: z.number(),
    status: z.string().nullable().optional(),
    conclusion: z.string().nullable().optional(),
    head_sha: z.string(),
    updated_at: z.string().nullable().optional(),
    pull_requests: z.array(associatedPullRequestSchema).optional(),
  }),
});

const workflowRunSignalEventSchema = z.object({
  action: z.enum(["requested", "in_progress", "completed"]),
  repository: repositorySchema,
  workflow_run: z.object({
    id: z.number(),
    check_suite_id: z.number().nullable().optional(),
    status: z.string().nullable().optional(),
    conclusion: z.string().nullable().optional(),
    head_sha: z.string(),
    updated_at: z.string().nullable().optional(),
    pull_requests: z.array(associatedPullRequestSchema).optional(),
  }),
});

const reviewSignalEventSchema = z.object({
  action: z.enum(["submitted", "dismissed"]),
  repository: repositorySchema,
  pull_request: z.object({
    number: z.number(),
    head: z.object({ sha: z.string() }),
    base: prRefSchema.optional(),
  }),
  review: z.object({
    id: z.number(),
    state: z.string(),
    submitted_at: z.string().nullable().optional(),
    user: z.object({ login: z.string() }).nullable().optional(),
  }),
});

/** Wire contract between github-bot and the control plane. */
export const pullRequestSignalSchema = z.object({
  repositoryId: z.number(),
  repoOwner: z.string().min(1),
  repoName: z.string().min(1),
  /** Commit the signal is about; CI results for any other head are stale. */
  headSha: z.string().min(1),
  /** Same-repository PR numbers GitHub associated with the event; may be empty. */
  prNumbers: z.array(z.number()),
  /** Event time (epoch ms): the monotonic guard for out-of-order deliveries. */
  eventAtMs: z.number(),
  ci: z
    .object({
      /** Identity of the check suite; workflow runs map to their check suite. */
      suiteKey: z.string().min(1),
      state: z.enum(["running", "passed", "failed"]),
    })
    .optional(),
  review: z
    .object({
      reviewId: z.number(),
      reviewer: z.string().min(1),
      state: z.enum(["approved", "changes_requested", "commented", "dismissed"]),
    })
    .optional(),
});
export type PullRequestSignal = z.infer<typeof pullRequestSignalSchema>;

const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(["success", "neutral", "skipped"]);

/** In-progress statuses map to running; a completed run maps by conclusion. */
function ciStateOf(
  action: string,
  conclusion: string | null | undefined
): PullRequestCiState | null {
  if (action !== "completed") return "running";
  if (!conclusion) return null;
  return PASSING_CONCLUSIONS.has(conclusion) ? "passed" : "failed";
}

function parseMs(value: string | null | undefined, fallbackMs: number): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? fallbackMs : parsed;
}

/** Fork PRs are never agent PRs: keep only PRs whose head and base repos match. */
function sameRepositoryNumbers(
  pullRequests: z.infer<typeof associatedPullRequestSchema>[] | undefined
): number[] {
  return (pullRequests ?? [])
    .filter((pr) => {
      const headId = pr.head?.repo?.id;
      const baseId = pr.base?.repo?.id;
      return headId === undefined || baseId === undefined || headId === baseId;
    })
    .map((pr) => pr.number);
}

/**
 * Normalize check_suite (requested/rerequested/completed), workflow_run
 * (requested/in_progress/completed) and pull_request_review (submitted/
 * dismissed) into a PR signal. Null when the event is not a signal or the
 * payload is malformed. `receivedAtMs` stands in for payloads without a
 * provider timestamp.
 */
export function normalizePullRequestSignal(
  githubEventHeader: string,
  payload: unknown,
  receivedAtMs: number
): PullRequestSignal | null {
  switch (githubEventHeader) {
    case "check_suite": {
      const parsed = checkSuiteSignalEventSchema.safeParse(payload);
      if (!parsed.success) return null;
      const { action, repository, check_suite: suite } = parsed.data;
      const state = ciStateOf(action, suite.conclusion);
      if (!state) return null;
      return {
        repositoryId: repository.id,
        repoOwner: repository.owner.login,
        repoName: repository.name,
        headSha: suite.head_sha,
        prNumbers: sameRepositoryNumbers(suite.pull_requests),
        eventAtMs: parseMs(suite.updated_at, receivedAtMs),
        ci: { suiteKey: `suite:${suite.id}`, state },
      };
    }
    case "workflow_run": {
      const parsed = workflowRunSignalEventSchema.safeParse(payload);
      if (!parsed.success) return null;
      const { action, repository, workflow_run: run } = parsed.data;
      const state = ciStateOf(action, run.conclusion);
      if (!state) return null;
      return {
        repositoryId: repository.id,
        repoOwner: repository.owner.login,
        repoName: repository.name,
        headSha: run.head_sha,
        prNumbers: sameRepositoryNumbers(run.pull_requests),
        eventAtMs: parseMs(run.updated_at, receivedAtMs),
        // A run belongs to a check suite; sharing the key keeps both events of
        // one workflow from counting as two suites.
        ci: { suiteKey: `suite:${run.check_suite_id ?? `run:${run.id}`}`, state },
      };
    }
    case "pull_request_review": {
      const parsed = reviewSignalEventSchema.safeParse(payload);
      if (!parsed.success) return null;
      const { action, repository, pull_request: pr, review } = parsed.data;
      const reviewer = review.user?.login;
      if (!reviewer) return null;
      const reviewState = action === "dismissed" ? "dismissed" : review.state.toLowerCase();
      if (
        reviewState !== "approved" &&
        reviewState !== "changes_requested" &&
        reviewState !== "commented" &&
        reviewState !== "dismissed"
      ) {
        return null;
      }
      return {
        repositoryId: repository.id,
        repoOwner: repository.owner.login,
        repoName: repository.name,
        headSha: pr.head.sha,
        prNumbers: [pr.number],
        eventAtMs: parseMs(review.submitted_at, receivedAtMs),
        review: {
          reviewId: review.id,
          reviewer: reviewer.toLowerCase(),
          state: reviewState,
        },
      };
    }
    default:
      return null;
  }
}
