/**
 * GitHub reads behind the pull request inbox: a search across the
 * installation's owners, one pull request's detail, and its changed files.
 *
 * The list and detail use GraphQL so one request carries the reviewers,
 * check rollup and diff stats that REST would need a request per PR for.
 * Files use REST because GraphQL does not expose patches.
 */

import { z } from "zod";
import {
  PULL_REQUEST_INBOX_PAGE_SIZE,
  PULL_REQUEST_FILE_STATUSES,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestCommit,
  type PullRequestDetail,
  type PullRequestFile,
  type PullRequestFilesResponse,
  type PullRequestInboxItem,
  type PullRequestInboxPage,
  type PullRequestInboxState,
  type PullRequestReviewer,
  type PullRequestReviewerState,
  type PullRequestTimelineItem,
} from "@open-inspect/shared/types/pull-request-inbox";

/** Requests the inbox makes, already authenticated as the installation. */
export interface GitHubInboxTransport {
  graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    schema: z.ZodType<T>,
    operation: string
  ): Promise<T>;
  restJson<T>(path: string, schema: z.ZodType<T>, operation: string): Promise<T>;
}

/**
 * Filters already resolved to logins. `repositories` (full names) bounds the
 * search to the installation exactly; `owners` is the fallback when there are
 * more repositories than one search string should name.
 */
export interface GitHubInboxSearch {
  owners: readonly string[];
  repositories?: readonly string[];
  state: PullRequestInboxState;
  reviewerLogin?: string;
  authorLogin?: string;
  text?: string;
  after?: string;
  before?: string;
}

/** The most commits and timeline items one detail read returns. */
export const PULL_REQUEST_DETAIL_ITEM_LIMIT = 100;
/** GitHub lists at most 3000 files; the inbox stops after this many pages of 100. */
const MAX_FILE_PAGES = 10;
const FILES_PER_PAGE = 100;
const MAX_REVIEWERS = 20;
/** Installations with at most this many repositories are searched by `repo:` qualifier. */
export const MAX_INBOX_SEARCH_REPOSITORIES = 50;

// ─── GraphQL documents ──────────────────────────────────────────────────────

const ACTOR_FIELDS = `__typename login avatarUrl`;

const REVIEWER_FIELDS = `
  reviewRequests(first: ${MAX_REVIEWERS}) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login avatarUrl }
        ... on Bot { login avatarUrl }
        ... on Mannequin { login avatarUrl }
        ... on Team { slug avatarUrl organization { login } }
      }
    }
  }
  latestReviews(first: ${MAX_REVIEWERS}) {
    nodes { state author { ${ACTOR_FIELDS} } }
  }`;

const ITEM_FIELDS = `
  id number title url state isDraft createdAt updatedAt
  additions deletions changedFiles
  comments { totalCount }
  author { ${ACTOR_FIELDS} }
  repository { name owner { login } }
  ${REVIEWER_FIELDS}
  statusRollup: commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

const SEARCH_QUERY = `
query PullRequestInbox($query: String!, $first: Int, $last: Int, $after: String, $before: String) {
  search(query: $query, type: ISSUE, first: $first, last: $last, after: $after, before: $before) {
    issueCount
    pageInfo { startCursor endCursor hasNextPage hasPreviousPage }
    nodes { __typename ... on PullRequest { ${ITEM_FIELDS} } }
  }
}`;

const DETAIL_QUERY = `
query PullRequestDetail($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${ITEM_FIELDS}
      body baseRefName headRefName mergedAt closedAt
      checks: commits(last: 1) {
        nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl title }
          ... on StatusContext { context state targetUrl description }
        } } } } }
      }
      commitList: commits(first: ${PULL_REQUEST_DETAIL_ITEM_LIMIT}) {
        totalCount
        nodes { commit {
          oid messageHeadline committedDate url
          author { name user { login avatarUrl } }
        } }
      }
      timelineItems(first: ${PULL_REQUEST_DETAIL_ITEM_LIMIT}, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW]) {
        nodes {
          __typename
          ... on IssueComment { id body createdAt url author { ${ACTOR_FIELDS} } }
          ... on PullRequestReview {
            id body state createdAt url
            author { ${ACTOR_FIELDS} }
            comments { totalCount }
          }
        }
      }
    }
  }
}`;

// ─── Response schemas ───────────────────────────────────────────────────────

const actorSchema = z
  .object({ __typename: z.string(), login: z.string(), avatarUrl: z.string().nullish() })
  .nullable();

const requestedReviewerSchema = z
  .union([
    z.object({
      __typename: z.literal("Team"),
      slug: z.string(),
      avatarUrl: z.string().nullish(),
      organization: z.object({ login: z.string() }),
    }),
    z.object({ __typename: z.string(), login: z.string(), avatarUrl: z.string().nullish() }),
  ])
  .nullable();

const reviewStateSchema = z.enum([
  "PENDING",
  "COMMENTED",
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
]);

const rollupStateSchema = z.enum(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]);

const itemNodeSchema = z.object({
  id: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  comments: z.object({ totalCount: z.number() }),
  author: actorSchema,
  repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
  reviewRequests: z
    .object({ nodes: z.array(z.object({ requestedReviewer: requestedReviewerSchema }).nullable()) })
    .nullable(),
  latestReviews: z
    .object({
      nodes: z.array(z.object({ state: reviewStateSchema, author: actorSchema }).nullable()),
    })
    .nullable(),
  statusRollup: z.object({
    nodes: z.array(
      z
        .object({
          commit: z.object({
            statusCheckRollup: z.object({ state: rollupStateSchema }).nullable(),
          }),
        })
        .nullable()
    ),
  }),
});
type ItemNode = z.infer<typeof itemNodeSchema>;

const searchResponseSchema = z.object({
  search: z.object({
    issueCount: z.number(),
    pageInfo: z.object({
      startCursor: z.string().nullable(),
      endCursor: z.string().nullable(),
      hasNextPage: z.boolean(),
      hasPreviousPage: z.boolean(),
    }),
    // Non-PR nodes come back as `{ __typename }` alone; keep them and skip after parsing.
    nodes: z.array(z.union([itemNodeSchema, z.object({ __typename: z.string() })]).nullable()),
  }),
});

const checkContextSchema = z.union([
  z.object({
    __typename: z.literal("CheckRun"),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    detailsUrl: z.string().nullable(),
    title: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal("StatusContext"),
    context: z.string(),
    state: z.string(),
    targetUrl: z.string().nullable(),
    description: z.string().nullable(),
  }),
]);

const detailNodeSchema = itemNodeSchema.extend({
  body: z.string(),
  baseRefName: z.string(),
  headRefName: z.string(),
  mergedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  checks: z.object({
    nodes: z.array(
      z
        .object({
          commit: z.object({
            statusCheckRollup: z
              .object({ contexts: z.object({ nodes: z.array(checkContextSchema.nullable()) }) })
              .nullable(),
          }),
        })
        .nullable()
    ),
  }),
  commitList: z.object({
    totalCount: z.number(),
    nodes: z.array(
      z
        .object({
          commit: z.object({
            oid: z.string(),
            messageHeadline: z.string(),
            committedDate: z.string(),
            url: z.string(),
            author: z
              .object({
                name: z.string().nullable(),
                user: z.object({ login: z.string(), avatarUrl: z.string().nullish() }).nullable(),
              })
              .nullable(),
          }),
        })
        .nullable()
    ),
  }),
  timelineItems: z.object({
    nodes: z.array(
      z
        .union([
          z.object({
            __typename: z.literal("IssueComment"),
            id: z.string(),
            body: z.string(),
            createdAt: z.string(),
            url: z.string().nullable(),
            author: actorSchema,
          }),
          z.object({
            __typename: z.literal("PullRequestReview"),
            id: z.string(),
            body: z.string(),
            state: reviewStateSchema,
            createdAt: z.string(),
            url: z.string().nullable(),
            author: actorSchema,
            comments: z.object({ totalCount: z.number() }),
          }),
        ])
        .nullable()
    ),
  }),
});

const detailResponseSchema = z.object({
  repository: z.object({ pullRequest: detailNodeSchema.nullable() }).nullable(),
});

const restFileSchema = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.enum(PULL_REQUEST_FILE_STATUSES),
  additions: z.number(),
  deletions: z.number(),
  patch: z.string().optional(),
});
const restFilesSchema = z.array(restFileSchema);

// ─── Mapping ────────────────────────────────────────────────────────────────

function toActor(actor: z.infer<typeof actorSchema> | undefined): PullRequestActor | null {
  if (!actor) return null;
  return {
    login: actor.login,
    avatarUrl: actor.avatarUrl ?? null,
    isBot: actor.__typename === "Bot",
  };
}

const REVIEW_STATES: Record<z.infer<typeof reviewStateSchema>, PullRequestReviewerState> = {
  PENDING: "pending",
  COMMENTED: "commented",
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  DISMISSED: "dismissed",
};

/**
 * Requested reviewers first, then everyone who has reviewed. A reviewer whose
 * review was re-requested shows as requested, matching GitHub's sidebar.
 */
export function mergeReviewers(node: Pick<ItemNode, "reviewRequests" | "latestReviews">) {
  const reviewers = new Map<string, PullRequestReviewer>();
  for (const request of node.reviewRequests?.nodes ?? []) {
    const reviewer = request?.requestedReviewer;
    if (!reviewer) continue;
    if ("slug" in reviewer) {
      const login = `${reviewer.organization.login}/${reviewer.slug}`;
      reviewers.set(login, {
        login,
        avatarUrl: reviewer.avatarUrl ?? null,
        kind: "team",
        state: "requested",
      });
    } else {
      reviewers.set(reviewer.login, {
        login: reviewer.login,
        avatarUrl: reviewer.avatarUrl ?? null,
        kind: reviewer.__typename === "Bot" ? "bot" : "user",
        state: "requested",
      });
    }
  }
  for (const review of node.latestReviews?.nodes ?? []) {
    const author = review?.author;
    if (!review || !author || reviewers.has(author.login)) continue;
    reviewers.set(author.login, {
      login: author.login,
      avatarUrl: author.avatarUrl ?? null,
      kind: author.__typename === "Bot" ? "bot" : "user",
      state: REVIEW_STATES[review.state],
    });
  }
  return [...reviewers.values()];
}

function toChecksState(node: ItemNode): PullRequestChecksState | null {
  const state = node.statusRollup.nodes[0]?.commit.statusCheckRollup?.state;
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return null;
  }
}

function toItem(node: ItemNode): PullRequestInboxItem {
  return {
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    repoOwner: node.repository.owner.login,
    repoName: node.repository.name,
    state: node.state === "OPEN" ? "open" : node.state === "MERGED" ? "merged" : "closed",
    isDraft: node.isDraft,
    author: toActor(node.author),
    additions: node.additions,
    deletions: node.deletions,
    changedFiles: node.changedFiles,
    commentCount: node.comments.totalCount,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    reviewers: mergeReviewers(node),
    checks: toChecksState(node),
  };
}

const CHECK_RUN_CONCLUSIONS: Record<string, PullRequestCheck["state"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  TIMED_OUT: "failure",
  STARTUP_FAILURE: "failure",
  ACTION_REQUIRED: "failure",
  NEUTRAL: "neutral",
  SKIPPED: "skipped",
  CANCELLED: "cancelled",
  STALE: "neutral",
};

const STATUS_CONTEXT_STATES: Record<string, PullRequestCheck["state"]> = {
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "failure",
  PENDING: "pending",
  EXPECTED: "pending",
};

export function toCheck(context: z.infer<typeof checkContextSchema>): PullRequestCheck {
  if (context.__typename === "CheckRun") {
    const state =
      context.status === "COMPLETED"
        ? (CHECK_RUN_CONCLUSIONS[context.conclusion ?? ""] ?? "neutral")
        : "pending";
    return { name: context.name, state, url: context.detailsUrl, description: context.title };
  }
  return {
    name: context.context,
    state: STATUS_CONTEXT_STATES[context.state] ?? "neutral",
    url: context.targetUrl,
    description: context.description,
  };
}

// ─── Search query ───────────────────────────────────────────────────────────

const STATE_QUALIFIERS: Record<PullRequestInboxState, string> = {
  open: "is:open",
  closed: "is:closed is:unmerged",
  merged: "is:merged",
  all: "",
};

/**
 * The GitHub search string for an inbox page. Logins and owners are validated
 * by the caller; free text has its quotes removed so it cannot end the phrase.
 */
export function buildInboxSearchQuery(search: GitHubInboxSearch): string {
  const parts = ["is:pr", "archived:false", "sort:updated-desc", STATE_QUALIFIERS[search.state]];
  if (search.reviewerLogin) parts.push(`review-requested:${search.reviewerLogin}`);
  if (search.authorLogin) parts.push(`author:${search.authorLogin}`);
  if (search.repositories) {
    for (const repository of search.repositories) parts.push(`repo:${repository}`);
  } else {
    for (const owner of search.owners) parts.push(`user:${owner}`);
  }
  const text = search.text?.replace(/"/g, " ").trim();
  if (text) parts.push(text);
  return parts.filter(Boolean).join(" ");
}

// ─── Reads ──────────────────────────────────────────────────────────────────

/**
 * One page of pull requests. `isInstalled` drops results from repositories
 * outside the installation, which an owner-wide search can still return when
 * the installation covers only some of an owner's repositories. Such a page
 * can come back empty while `hasNextPage` stays true.
 */
export async function searchInboxPullRequests(
  transport: GitHubInboxTransport,
  search: GitHubInboxSearch,
  isInstalled: (owner: string, name: string) => boolean
): Promise<PullRequestInboxPage> {
  const paging = search.before
    ? { last: PULL_REQUEST_INBOX_PAGE_SIZE, before: search.before }
    : { first: PULL_REQUEST_INBOX_PAGE_SIZE, after: search.after };
  const data = await transport.graphql(
    SEARCH_QUERY,
    { query: buildInboxSearchQuery(search), ...paging },
    searchResponseSchema,
    "search pull requests"
  );
  const items = data.search.nodes
    .filter((node): node is ItemNode => node !== null && "number" in node)
    .filter((node) => isInstalled(node.repository.owner.login, node.repository.name))
    .map(toItem);
  return {
    items,
    totalCount: data.search.issueCount,
    startCursor: data.search.pageInfo.startCursor,
    endCursor: data.search.pageInfo.endCursor,
    hasNextPage: data.search.pageInfo.hasNextPage,
    hasPreviousPage: data.search.pageInfo.hasPreviousPage,
  };
}

/** A pull request's detail, or null when the repository has no such pull request. */
export async function getInboxPullRequestDetail(
  transport: GitHubInboxTransport,
  config: { owner: string; name: string; number: number }
): Promise<PullRequestDetail | null> {
  const data = await transport.graphql(
    DETAIL_QUERY,
    { owner: config.owner, name: config.name, number: config.number },
    detailResponseSchema,
    "get pull request detail"
  );
  const node = data.repository?.pullRequest;
  if (!node) return null;

  const contexts = node.checks.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const commits: PullRequestCommit[] = node.commitList.nodes.flatMap(
    (entry): PullRequestCommit[] => {
      if (!entry) return [];
      const { commit } = entry;
      const user = commit.author?.user;
      return [
        {
          sha: commit.oid,
          headline: commit.messageHeadline,
          url: commit.url,
          committedAt: commit.committedDate,
          author: user
            ? { login: user.login, avatarUrl: user.avatarUrl ?? null, isBot: false }
            : null,
          authorName: commit.author?.name ?? null,
        },
      ];
    }
  );
  const timeline: PullRequestTimelineItem[] = node.timelineItems.nodes.flatMap(
    (entry): PullRequestTimelineItem[] => {
      if (!entry) return [];
      if (entry.__typename === "IssueComment") {
        return [
          {
            id: entry.id,
            kind: "comment",
            author: toActor(entry.author),
            createdAt: entry.createdAt,
            body: entry.body,
            url: entry.url,
            reviewState: null,
            inlineCommentCount: 0,
          },
        ];
      }
      // A pending review is the viewer's unsubmitted draft; nobody else can see it.
      if (entry.state === "PENDING") return [];
      return [
        {
          id: entry.id,
          kind: "review",
          author: toActor(entry.author),
          createdAt: entry.createdAt,
          body: entry.body,
          url: entry.url,
          reviewState: REVIEW_STATES[entry.state],
          inlineCommentCount: entry.comments.totalCount,
        },
      ];
    }
  );

  return {
    ...toItem(node),
    body: node.body,
    baseBranch: node.baseRefName,
    headBranch: node.headRefName,
    mergedAt: node.mergedAt,
    closedAt: node.closedAt,
    checkRuns: contexts.flatMap((context) => (context ? [toCheck(context)] : [])),
    timeline,
    commits,
    commitCount: node.commitList.totalCount,
  };
}

/** The pull request's changed files, in GitHub's order, up to the page cap. */
export async function listInboxPullRequestFiles(
  transport: GitHubInboxTransport,
  config: { owner: string; name: string; number: number }
): Promise<PullRequestFilesResponse> {
  const files: PullRequestFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const batch = await transport.restJson(
      `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.name)}/pulls/${config.number}/files?per_page=${FILES_PER_PAGE}&page=${page}`,
      restFilesSchema,
      "list pull request files"
    );
    for (const file of batch) {
      files.push({
        filename: file.filename,
        previousFilename: file.previous_filename ?? null,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch ?? null,
      });
    }
    if (batch.length < FILES_PER_PAGE) return { files, truncated: false };
  }
  return { files, truncated: true };
}
