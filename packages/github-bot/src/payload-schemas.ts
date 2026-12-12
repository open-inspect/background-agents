import { z } from "zod";

const githubUserSchema = z.object({
  login: z.string(),
});

const githubSenderSchema = githubUserSchema.extend({
  id: z.number(),
  avatar_url: z.string(),
});

const repositorySchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  owner: githubUserSchema,
  name: z.string(),
  private: z.boolean(),
});

const webhookSummaryRepositorySchema = z.object({
  owner: githubUserSchema,
  name: z.string(),
});

const webhookNumberedObjectSchema = z.object({
  number: z.number().optional(),
});

const pullRequestSchema = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable(),
  user: githubUserSchema,
  head: z.object({ ref: z.string(), sha: z.string() }),
  base: z.object({ ref: z.string() }),
});

/** A pull request as `GET /repos/{owner}/{repo}/pulls/{number}` returns it. */
export const pullRequestResponseSchema = pullRequestSchema.extend({
  state: z.enum(["open", "closed"]),
});

export const pullRequestOpenedPayloadSchema = z.object({
  action: z.literal("opened"),
  pull_request: pullRequestSchema.extend({ draft: z.boolean() }),
  repository: repositorySchema,
  sender: githubSenderSchema,
});

/** A push to a pull request, or a draft marked ready: the events review timing can act on. */
export const pullRequestUpdatedPayloadSchema = pullRequestOpenedPayloadSchema.extend({
  action: z.enum(["synchronize", "ready_for_review"]),
});

/** A merge queue asking for checks on the commit it built. */
export const mergeGroupChecksRequestedPayloadSchema = z.object({
  action: z.literal("checks_requested"),
  merge_group: z.object({ head_sha: z.string().min(1), head_ref: z.string().min(1) }),
  repository: repositorySchema,
});

export const reviewRequestedPayloadSchema = z.object({
  action: z.literal("review_requested"),
  pull_request: pullRequestSchema,
  requested_reviewer: githubUserSchema.nullable().optional(),
  repository: repositorySchema,
  sender: githubSenderSchema,
});

export const issueCommentPayloadSchema = z.object({
  action: z.literal("created"),
  issue: z.object({
    number: z.number(),
    title: z.string(),
    pull_request: z.object({ url: z.string() }).optional(),
  }),
  comment: z.object({
    id: z.number(),
    body: z.string(),
    user: githubUserSchema,
  }),
  repository: repositorySchema,
  sender: githubSenderSchema,
});

export const reviewCommentPayloadSchema = z.object({
  action: z.literal("created"),
  pull_request: pullRequestSchema.omit({ body: true, user: true }),
  comment: z.object({
    id: z.number(),
    // Set on a reply: the thread's top-level comment, the only id GitHub's replies endpoint accepts.
    in_reply_to_id: z.number().nullish(),
    body: z.string(),
    path: z.string(),
    diff_hunk: z.string(),
    user: githubUserSchema,
  }),
  repository: repositorySchema,
  sender: githubSenderSchema,
});

export const webhookSummaryPayloadSchema = z
  .object({
    action: z.unknown().optional(),
    repository: webhookSummaryRepositorySchema.nullable().optional(),
    sender: githubUserSchema.nullable().optional(),
    pull_request: webhookNumberedObjectSchema.nullable().optional(),
    issue: webhookNumberedObjectSchema.nullable().optional(),
  })
  .passthrough();

export const requestedReviewerPayloadSchema = z
  .object({
    requested_reviewer: githubUserSchema.nullable().optional(),
  })
  .passthrough();

export const webhookActionPayloadSchema = z
  .object({
    action: z.unknown().optional(),
  })
  .passthrough();

export type PullRequestOpenedPayload = z.infer<typeof pullRequestOpenedPayloadSchema>;
export type PullRequestUpdatedPayload = z.infer<typeof pullRequestUpdatedPayloadSchema>;
export type MergeGroupChecksRequestedPayload = z.infer<
  typeof mergeGroupChecksRequestedPayloadSchema
>;
export type ReviewRequestedPayload = z.infer<typeof reviewRequestedPayloadSchema>;
export type IssueCommentPayload = z.infer<typeof issueCommentPayloadSchema>;
export type ReviewCommentPayload = z.infer<typeof reviewCommentPayloadSchema>;
export type WebhookSummaryPayload = z.infer<typeof webhookSummaryPayloadSchema>;
export type PullRequestResponse = z.infer<typeof pullRequestResponseSchema>;
