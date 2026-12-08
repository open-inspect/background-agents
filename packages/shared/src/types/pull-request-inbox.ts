/**
 * Pull request inbox: pull requests across the repositories the SCM
 * installation can reach, independent of any session.
 */

import { z } from "zod";

export const PULL_REQUEST_INBOX_STATES = ["open", "closed", "merged", "all"] as const;
export const pullRequestInboxStateSchema = z.enum(PULL_REQUEST_INBOX_STATES);
export type PullRequestInboxState = z.infer<typeof pullRequestInboxStateSchema>;

/** The value of the `reviewer`/`author` filters that means the signed-in user. */
export const PULL_REQUEST_INBOX_VIEWER = "me";

export const PULL_REQUEST_INBOX_PAGE_SIZE = 25;
/** Longest free-text search the inbox accepts. */
export const MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH = 200;

/** GitHub logins: alphanumerics and single hyphens, plus the `[bot]` suffix apps carry. */
const SCM_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\[bot\])?$/;

export function isScmLogin(value: string): boolean {
  return SCM_LOGIN_PATTERN.test(value);
}

const loginFilterSchema = z
  .string()
  .refine((value) => value === PULL_REQUEST_INBOX_VIEWER || isScmLogin(value), {
    message: "Must be a login or 'me'",
  });

export const pullRequestInboxQuerySchema = z.object({
  state: pullRequestInboxStateSchema.default("open"),
  reviewer: loginFilterSchema.optional(),
  author: loginFilterSchema.optional(),
  q: z.string().trim().max(MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH).optional(),
  /** Opaque provider cursor for the page after (`after`) or before (`before`) the current one. */
  after: z.string().min(1).max(512).optional(),
  before: z.string().min(1).max(512).optional(),
});
export type PullRequestInboxQuery = z.infer<typeof pullRequestInboxQuerySchema>;

export const pullRequestActorSchema = z.object({
  login: z.string(),
  avatarUrl: z.string().nullable(),
  isBot: z.boolean(),
});
export type PullRequestActor = z.infer<typeof pullRequestActorSchema>;

export const PULL_REQUEST_REVIEWER_STATES = [
  "requested",
  "approved",
  "changes_requested",
  "commented",
  "dismissed",
  "pending",
] as const;
export const pullRequestReviewerStateSchema = z.enum(PULL_REQUEST_REVIEWER_STATES);
export type PullRequestReviewerState = z.infer<typeof pullRequestReviewerStateSchema>;

export const pullRequestReviewerSchema = z.object({
  /** User or bot login, or `org/team-slug` for a team. */
  login: z.string(),
  avatarUrl: z.string().nullable(),
  kind: z.enum(["user", "bot", "team"]),
  state: pullRequestReviewerStateSchema,
});
export type PullRequestReviewer = z.infer<typeof pullRequestReviewerSchema>;

/** Rolled-up state of a pull request's checks on its head commit; null when it has none. */
export const pullRequestChecksStateSchema = z.enum(["success", "failure", "pending"]);
export type PullRequestChecksState = z.infer<typeof pullRequestChecksStateSchema>;

export const pullRequestLifecycleSchema = z.enum(["open", "closed", "merged"]);

export const pullRequestInboxItemSchema = z.object({
  /** Provider node id; stable across renames. */
  id: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  repoOwner: z.string(),
  repoName: z.string(),
  state: pullRequestLifecycleSchema,
  isDraft: z.boolean(),
  author: pullRequestActorSchema.nullable(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  commentCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  reviewers: z.array(pullRequestReviewerSchema),
  checks: pullRequestChecksStateSchema.nullable(),
});
export type PullRequestInboxItem = z.infer<typeof pullRequestInboxItemSchema>;

export const pullRequestInboxPageSchema = z.object({
  items: z.array(pullRequestInboxItemSchema),
  totalCount: z.number().int().nonnegative(),
  startCursor: z.string().nullable(),
  endCursor: z.string().nullable(),
  hasNextPage: z.boolean(),
  hasPreviousPage: z.boolean(),
});
export type PullRequestInboxPage = z.infer<typeof pullRequestInboxPageSchema>;

export const pullRequestInboxResponseSchema = pullRequestInboxPageSchema.extend({
  /** The signed-in user's SCM login; null when they have not linked one. */
  viewerLogin: z.string().nullable(),
});
export type PullRequestInboxResponse = z.infer<typeof pullRequestInboxResponseSchema>;

export const pullRequestCheckSchema = z.object({
  name: z.string(),
  state: z.enum(["success", "failure", "pending", "neutral", "skipped", "cancelled"]),
  url: z.string().nullable(),
  description: z.string().nullable(),
});
export type PullRequestCheck = z.infer<typeof pullRequestCheckSchema>;

export const pullRequestTimelineItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["comment", "review"]),
  author: pullRequestActorSchema.nullable(),
  createdAt: z.string(),
  body: z.string(),
  url: z.string().nullable(),
  /** Review verdict; null for plain comments. */
  reviewState: pullRequestReviewerStateSchema.nullable(),
  /** Inline comments attached to a review. */
  inlineCommentCount: z.number().int().nonnegative(),
});
export type PullRequestTimelineItem = z.infer<typeof pullRequestTimelineItemSchema>;

export const pullRequestCommitSchema = z.object({
  sha: z.string(),
  headline: z.string(),
  url: z.string(),
  committedAt: z.string(),
  author: pullRequestActorSchema.nullable(),
  authorName: z.string().nullable(),
});
export type PullRequestCommit = z.infer<typeof pullRequestCommitSchema>;

export const pullRequestDetailSchema = pullRequestInboxItemSchema.extend({
  body: z.string(),
  baseBranch: z.string(),
  headBranch: z.string(),
  mergedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  checkRuns: z.array(pullRequestCheckSchema),
  timeline: z.array(pullRequestTimelineItemSchema),
  commits: z.array(pullRequestCommitSchema),
  /** Total commits; `commits` holds at most the first page. */
  commitCount: z.number().int().nonnegative(),
});
export type PullRequestDetail = z.infer<typeof pullRequestDetailSchema>;

export const PULL_REQUEST_FILE_STATUSES = [
  "added",
  "removed",
  "modified",
  "renamed",
  "copied",
  "changed",
  "unchanged",
] as const;

export const pullRequestFileSchema = z.object({
  filename: z.string(),
  previousFilename: z.string().nullable(),
  status: z.enum(PULL_REQUEST_FILE_STATUSES),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** Unified-diff hunks without file headers; null for binary or oversized files. */
  patch: z.string().nullable(),
});
export type PullRequestFile = z.infer<typeof pullRequestFileSchema>;

export const pullRequestFilesResponseSchema = z.object({
  files: z.array(pullRequestFileSchema),
  /** True when the provider stopped listing before the last file. */
  truncated: z.boolean(),
});
export type PullRequestFilesResponse = z.infer<typeof pullRequestFilesResponseSchema>;
