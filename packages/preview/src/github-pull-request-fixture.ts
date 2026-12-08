/**
 * Pull requests on the fixture repository, in the shapes GitHub's GraphQL
 * search, pull request query and REST files listing return, so the pull
 * request inbox renders against the preview's fixture GitHub.
 */

const OWNER = "preview-org";
const NAME = "preview-app";
const HOUR_MS = 3600_000;

interface FixturePullRequest {
  number: number;
  title: string;
  author: string;
  authorType?: "User" | "Bot";
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft?: boolean;
  hoursAgo: number;
  additions: number;
  deletions: number;
  changedFiles: number;
  comments: number;
  rollup: "SUCCESS" | "FAILURE" | "PENDING" | null;
  requested: string[];
  reviews: {
    login: string;
    state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
    bot?: boolean;
  }[];
}

const PULL_REQUESTS: readonly FixturePullRequest[] = [
  {
    number: 42,
    title: "Let admins resume a person's job copy that paused itself",
    author: "preview-owner",
    state: "OPEN",
    hoursAgo: 0.2,
    additions: 90,
    deletions: 8,
    changedFiles: 3,
    comments: 6,
    rollup: "SUCCESS",
    requested: ["preview-owner"],
    reviews: [
      { login: "review-bot", state: "CHANGES_REQUESTED", bot: true },
      { login: "maria-dev", state: "COMMENTED" },
    ],
  },
  {
    number: 41,
    title: "Tables open sorted, worklists open on everyone, charts by day",
    author: "maria-dev",
    state: "OPEN",
    hoursAgo: 1,
    additions: 292,
    deletions: 44,
    changedFiles: 18,
    comments: 4,
    rollup: "PENDING",
    requested: ["preview-owner", "sam-ops"],
    reviews: [{ login: "review-bot", state: "COMMENTED", bot: true }],
  },
  {
    number: 40,
    title: "Attribute gateway bursts to the credential connection that ran",
    author: "sam-ops",
    state: "OPEN",
    isDraft: true,
    hoursAgo: 3,
    additions: 232,
    deletions: 20,
    changedFiles: 9,
    comments: 0,
    rollup: "FAILURE",
    requested: ["preview-owner"],
    reviews: [],
  },
  {
    number: 39,
    title: "Merge main into design/redesign",
    author: "maria-dev",
    state: "OPEN",
    hoursAgo: 26,
    additions: 150814,
    deletions: 106587,
    changedFiles: 3124,
    comments: 11,
    rollup: "FAILURE",
    requested: [],
    reviews: [
      { login: "preview-owner", state: "APPROVED" },
      { login: "sam-ops", state: "APPROVED" },
      { login: "review-bot", state: "COMMENTED", bot: true },
      { login: "lee-qa", state: "COMMENTED" },
    ],
  },
  {
    number: 37,
    title: "Add an automatic eval for the live coach",
    author: "dependabot",
    authorType: "Bot",
    state: "MERGED",
    hoursAgo: 50,
    additions: 1351,
    deletions: 0,
    changedFiles: 11,
    comments: 5,
    rollup: "SUCCESS",
    requested: [],
    reviews: [{ login: "preview-owner", state: "APPROVED" }],
  },
];

function avatar(login: string): string {
  // A data URL keeps the preview offline; the letter tile stands in for a photo.
  const hue = [...login].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="hsl(${hue} 55% 55%)"/><text x="20" y="26" font-family="sans-serif" font-size="18" fill="white" text-anchor="middle">${login.charAt(0).toUpperCase()}</text></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function actor(login: string, bot = false) {
  return { __typename: bot ? "Bot" : "User", login, avatarUrl: avatar(login) };
}

function iso(hoursAgo: number): string {
  return new Date(Date.now() - hoursAgo * HOUR_MS).toISOString();
}

function itemNode(pr: FixturePullRequest) {
  return {
    __typename: "PullRequest",
    id: `PR_fixture_${pr.number}`,
    number: pr.number,
    title: pr.title,
    url: `https://github.com/${OWNER}/${NAME}/pull/${pr.number}`,
    state: pr.state,
    isDraft: pr.isDraft ?? false,
    createdAt: iso(pr.hoursAgo + 5),
    updatedAt: iso(pr.hoursAgo),
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    comments: { totalCount: pr.comments },
    author: actor(pr.author, pr.authorType === "Bot"),
    repository: { name: NAME, owner: { login: OWNER } },
    reviewRequests: {
      nodes: pr.requested.map((login) => ({ requestedReviewer: actor(login) })),
    },
    latestReviews: {
      nodes: pr.reviews.map((review) => ({
        state: review.state,
        author: actor(review.login, review.bot),
      })),
    },
    statusRollup: {
      nodes: [{ commit: { statusCheckRollup: pr.rollup ? { state: pr.rollup } : null } }],
    },
  };
}

function matchesSearch(pr: FixturePullRequest, query: string): boolean {
  const qualifiers = query.split(/\s+/);
  if (qualifiers.includes("is:open") && pr.state !== "OPEN") return false;
  if (qualifiers.includes("is:merged") && pr.state !== "MERGED") return false;
  if (qualifiers.includes("is:unmerged") && pr.state !== "CLOSED") return false;
  const reviewer = qualifiers.find((part) => part.startsWith("review-requested:"));
  if (reviewer && !pr.requested.includes(reviewer.slice("review-requested:".length))) return false;
  const author = qualifiers.find((part) => part.startsWith("author:"));
  if (author && pr.author !== author.slice("author:".length)) return false;
  const text = qualifiers
    .filter((part) => !part.includes(":"))
    .join(" ")
    .trim()
    .toLowerCase();
  return !text || pr.title.toLowerCase().includes(text);
}

function searchResponse(query: string) {
  const nodes = PULL_REQUESTS.filter((pr) => matchesSearch(pr, query)).map(itemNode);
  return {
    data: {
      search: {
        issueCount: nodes.length,
        pageInfo: {
          startCursor: null,
          endCursor: null,
          hasNextPage: false,
          hasPreviousPage: false,
        },
        nodes,
      },
    },
  };
}

const DESCRIPTION = `## What
A company admin may now resume a person's own copy of an app's job when that copy paused itself. The admin still cannot see the copy or its records.

## Why
A crash paused 16 jobs on staging. They were people's own copies, so nobody but each owner could restart them.

## How
- \`access.may_resume\`: whoever may edit the job, or a same-company admin when the job is a confirmed per-person copy.
- Every resume path (API, MCP tool, chat) goes through it.`;

function detailResponse(number: number) {
  const pr = PULL_REQUESTS.find((candidate) => candidate.number === number);
  if (!pr) {
    return {
      data: { repository: { pullRequest: null } },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }],
    };
  }
  return {
    data: {
      repository: {
        pullRequest: {
          ...itemNode(pr),
          body: DESCRIPTION,
          baseRefName: "main",
          headRefName: `feature/pr-${pr.number}`,
          mergedAt: pr.state === "MERGED" ? iso(pr.hoursAgo) : null,
          closedAt: pr.state === "OPEN" ? null : iso(pr.hoursAgo),
          checks: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "lint",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                          detailsUrl: null,
                          title: null,
                        },
                        {
                          __typename: "CheckRun",
                          name: "unit tests",
                          status: pr.rollup === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
                          conclusion: pr.rollup === "FAILURE" ? "FAILURE" : "SUCCESS",
                          detailsUrl: null,
                          title: null,
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
          commitList: {
            totalCount: 2,
            nodes: [
              {
                commit: {
                  oid: "1".repeat(40),
                  messageHeadline: "Let same-company admins resume paused per-person copies",
                  committedDate: iso(pr.hoursAgo + 4),
                  url: `https://github.com/${OWNER}/${NAME}/commit/${"1".repeat(40)}`,
                  author: {
                    name: pr.author,
                    user: { login: pr.author, avatarUrl: avatar(pr.author) },
                  },
                },
              },
              {
                commit: {
                  oid: "2".repeat(40),
                  messageHeadline: "Restrict the response for a non-owner admin",
                  committedDate: iso(pr.hoursAgo + 1),
                  url: `https://github.com/${OWNER}/${NAME}/commit/${"2".repeat(40)}`,
                  author: {
                    name: pr.author,
                    user: { login: pr.author, avatarUrl: avatar(pr.author) },
                  },
                },
              },
            ],
          },
          timelineItems: {
            nodes: [
              {
                __typename: "PullRequestReview",
                id: "R_fixture_1",
                body: "Blocking: 1 · Non-blocking: 1\n\nThe new path discloses the private copy to a non-owner admin. Restrict the response before merging.",
                state: "CHANGES_REQUESTED",
                createdAt: iso(pr.hoursAgo + 3),
                url: `https://github.com/${OWNER}/${NAME}/pull/${pr.number}#review-1`,
                author: actor("review-bot", true),
                comments: { totalCount: 2 },
              },
              {
                __typename: "IssueComment",
                id: "C_fixture_1",
                body: "@review-bot please re-review: the blocking item is fixed.",
                createdAt: iso(pr.hoursAgo + 1),
                url: null,
                author: actor(pr.author),
              },
            ],
          },
        },
      },
    },
  };
}

/** Answers a GraphQL request body, or null when it is not one the inbox sends. */
export function pullRequestGraphqlResponse(body: string): object | null {
  let parsed: { query?: unknown; variables?: Record<string, unknown> };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    return null;
  }
  if (typeof parsed.query !== "string") return null;
  const variables = parsed.variables ?? {};
  if (parsed.query.includes("query PullRequestInbox") && typeof variables.query === "string") {
    return searchResponse(variables.query);
  }
  if (
    parsed.query.includes("query PullRequestDetail") &&
    variables.owner === OWNER &&
    variables.name === NAME &&
    typeof variables.number === "number"
  ) {
    return detailResponse(variables.number);
  }
  return null;
}

const FILES_PATH = new RegExp(`^/repos/${OWNER}/${NAME}/pulls/(\\d+)/files$`);

/** Answers a files listing for a fixture pull request, or null for any other path. */
export function pullRequestFilesResponse(pathname: string, search: string): object | null {
  const match = FILES_PATH.exec(pathname);
  if (!match || !/^\?per_page=100&page=\d+$/.test(search)) return null;
  if (!PULL_REQUESTS.some((pr) => pr.number === Number(match[1]))) return null;
  if (search !== "?per_page=100&page=1") return [];
  return [
    {
      filename: "backend/access.py",
      status: "modified",
      additions: 12,
      deletions: 3,
      patch:
        "@@ -40,4 +40,11 @@ def may_edit(principal, job):\n     return job.owner_id == principal.id\n \n-def may_resume(principal, job):\n-    return may_edit(principal, job)\n+def may_resume(principal, job):\n+    if may_edit(principal, job):\n+        return True\n+    return (\n+        principal.is_admin\n+        and principal.company_id == job.company_id\n+        and job.is_personal_copy\n+        and not job.paused_by_owner\n+    )\n",
    },
    {
      filename: "backend/lifecycle.py",
      status: "modified",
      additions: 2,
      deletions: 2,
      patch:
        "@@ -88,3 +88,3 @@ async def resume(principal, job_id):\n     job = await load(job_id)\n-    if not access.may_edit(principal, job):\n+    if not access.may_resume(principal, job):\n         raise Forbidden()\n",
    },
    {
      filename: "docs/release-notes.md",
      status: "added",
      additions: 3,
      deletions: 0,
      patch:
        "@@ -0,0 +1,3 @@\n+## Resume paused copies\n+\n+Admins can resume a person's own copy of a job that paused itself.\n",
    },
  ];
}
