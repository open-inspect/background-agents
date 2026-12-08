import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import {
  buildInboxSearchQuery,
  getInboxPullRequestDetail,
  listInboxPullRequestFiles,
  mergeReviewers,
  searchInboxPullRequests,
  toCheck,
  type GitHubInboxTransport,
} from "./github-pull-request-inbox";

function transport(
  graphqlData: unknown,
  restPages: unknown[][] = []
): GitHubInboxTransport & { graphqlCalls: unknown[][]; restPaths: string[] } {
  const graphqlCalls: unknown[][] = [];
  const restPaths: string[] = [];
  return {
    graphqlCalls,
    restPaths,
    async graphql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>) {
      graphqlCalls.push([query, variables]);
      return schema.parse(graphqlData);
    },
    async restJson<T>(path: string, schema: z.ZodType<T>) {
      restPaths.push(path);
      return schema.parse(restPages[restPaths.length - 1] ?? []);
    },
  };
}

function prNode(overrides: Record<string, unknown> = {}) {
  return {
    __typename: "PullRequest",
    id: "PR_1",
    number: 12,
    title: "Fix the thing",
    url: "https://github.com/acme/app/pull/12",
    state: "OPEN",
    isDraft: false,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    comments: { totalCount: 4 },
    author: { __typename: "User", login: "octocat", avatarUrl: "https://a/1" },
    repository: { name: "app", owner: { login: "acme" } },
    reviewRequests: { nodes: [] },
    latestReviews: { nodes: [] },
    statusRollup: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    ...overrides,
  };
}

describe("buildInboxSearchQuery", () => {
  it("scopes to the installation owners and applies filters", () => {
    expect(
      buildInboxSearchQuery({
        owners: ["acme", "widgets"],
        state: "open",
        reviewerLogin: "alice",
        authorLogin: "bob",
        text: 'fix "login"',
      })
    ).toBe(
      "is:pr archived:false sort:updated-desc is:open review-requested:alice author:bob user:acme user:widgets fix  login"
    );
  });

  it("names installed repositories instead of owners when given", () => {
    const query = buildInboxSearchQuery({
      owners: ["acme"],
      repositories: ["acme/api", "acme/web"],
      state: "open",
    });
    expect(query).toContain("repo:acme/api repo:acme/web");
    expect(query).not.toContain("user:");
  });

  it("distinguishes merged from closed and omits a state for all", () => {
    expect(buildInboxSearchQuery({ owners: ["acme"], state: "closed" })).toContain(
      "is:closed is:unmerged"
    );
    expect(buildInboxSearchQuery({ owners: ["acme"], state: "merged" })).toContain("is:merged");
    expect(buildInboxSearchQuery({ owners: ["acme"], state: "all" })).not.toContain("is:open");
  });
});

describe("mergeReviewers", () => {
  it("lists requested reviewers first and keeps a re-requested reviewer as requested", () => {
    const reviewers = mergeReviewers({
      reviewRequests: {
        nodes: [
          { requestedReviewer: { __typename: "User", login: "alice", avatarUrl: null } },
          {
            requestedReviewer: {
              __typename: "Team",
              slug: "core",
              avatarUrl: null,
              organization: { login: "acme" },
            },
          },
        ],
      },
      latestReviews: {
        nodes: [
          { state: "APPROVED", author: { __typename: "User", login: "alice", avatarUrl: null } },
          {
            state: "CHANGES_REQUESTED",
            author: { __typename: "Bot", login: "reviewer", avatarUrl: "https://a/2" },
          },
        ],
      },
    });
    expect(reviewers).toEqual([
      { login: "alice", avatarUrl: null, kind: "user", state: "requested" },
      { login: "acme/core", avatarUrl: null, kind: "team", state: "requested" },
      { login: "reviewer", avatarUrl: "https://a/2", kind: "bot", state: "changes_requested" },
    ]);
  });
});

describe("searchInboxPullRequests", () => {
  it("maps pull requests, skips other nodes and drops repositories outside the installation", async () => {
    const fake = transport({
      search: {
        issueCount: 3,
        pageInfo: { startCursor: "s", endCursor: "e", hasNextPage: true, hasPreviousPage: false },
        nodes: [
          prNode(),
          { __typename: "Issue" },
          prNode({ id: "PR_2", repository: { name: "other", owner: { login: "acme" } } }),
          null,
        ],
      },
    });
    const page = await searchInboxPullRequests(
      fake,
      { owners: ["acme"], state: "open" },
      (owner, name) => `${owner}/${name}` === "acme/app"
    );
    expect(page).toMatchObject({
      totalCount: 3,
      startCursor: "s",
      endCursor: "e",
      hasNextPage: true,
      hasPreviousPage: false,
    });
    expect(page.items).toEqual([
      {
        id: "PR_1",
        number: 12,
        title: "Fix the thing",
        url: "https://github.com/acme/app/pull/12",
        repoOwner: "acme",
        repoName: "app",
        state: "open",
        isDraft: false,
        author: { login: "octocat", avatarUrl: "https://a/1", isBot: false },
        additions: 10,
        deletions: 2,
        changedFiles: 3,
        commentCount: 4,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-02T00:00:00Z",
        reviewers: [],
        checks: "success",
      },
    ]);
  });

  it("pages backwards with last/before", async () => {
    const fake = transport({
      search: {
        issueCount: 0,
        pageInfo: {
          startCursor: null,
          endCursor: null,
          hasNextPage: false,
          hasPreviousPage: false,
        },
        nodes: [],
      },
    });
    await searchInboxPullRequests(
      fake,
      { owners: ["acme"], state: "open", before: "cursor" },
      () => true
    );
    expect(fake.graphqlCalls[0][1]).toMatchObject({ last: 25, before: "cursor" });
    expect(fake.graphqlCalls[0][1]).not.toHaveProperty("first");
  });
});

describe("toCheck", () => {
  it("treats an unfinished check run as pending and maps status contexts", () => {
    expect(
      toCheck({
        __typename: "CheckRun",
        name: "ci",
        status: "IN_PROGRESS",
        conclusion: null,
        detailsUrl: null,
        title: null,
      })
    ).toMatchObject({ state: "pending" });
    expect(
      toCheck({
        __typename: "CheckRun",
        name: "ci",
        status: "COMPLETED",
        conclusion: "TIMED_OUT",
        detailsUrl: "https://ci",
        title: "Timed out",
      })
    ).toEqual({ name: "ci", state: "failure", url: "https://ci", description: "Timed out" });
    expect(
      toCheck({
        __typename: "StatusContext",
        context: "deploy",
        state: "ERROR",
        targetUrl: null,
        description: "boom",
      })
    ).toEqual({ name: "deploy", state: "failure", url: null, description: "boom" });
  });
});

describe("getInboxPullRequestDetail", () => {
  it("returns null when the repository has no such pull request", async () => {
    const fake = transport({ repository: { pullRequest: null } });
    await expect(
      getInboxPullRequestDetail(fake, { owner: "acme", name: "app", number: 9 })
    ).resolves.toBeNull();
  });

  it("maps checks, commits and the timeline, hiding unsubmitted reviews", async () => {
    const fake = transport({
      repository: {
        pullRequest: {
          ...prNode(),
          body: "Body",
          baseRefName: "main",
          headRefName: "feature",
          mergedAt: null,
          closedAt: null,
          checks: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        {
                          __typename: "CheckRun",
                          name: "test",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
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
            totalCount: 1,
            nodes: [
              {
                commit: {
                  oid: "abc1234def",
                  messageHeadline: "Start",
                  committedDate: "2026-12-01T00:00:00Z",
                  url: "https://github.com/acme/app/commit/abc",
                  author: { name: "Octo", user: { login: "octocat", avatarUrl: null } },
                },
              },
            ],
          },
          timelineItems: {
            nodes: [
              {
                __typename: "IssueComment",
                id: "C1",
                body: "Looks good",
                createdAt: "2026-12-01T01:00:00Z",
                url: null,
                author: { __typename: "User", login: "alice", avatarUrl: null },
              },
              {
                __typename: "PullRequestReview",
                id: "R1",
                body: "",
                state: "PENDING",
                createdAt: "2026-12-01T02:00:00Z",
                url: null,
                author: null,
                comments: { totalCount: 0 },
              },
              {
                __typename: "PullRequestReview",
                id: "R2",
                body: "Fix this",
                state: "CHANGES_REQUESTED",
                createdAt: "2026-12-01T03:00:00Z",
                url: "https://r",
                author: { __typename: "Bot", login: "reviewer", avatarUrl: null },
                comments: { totalCount: 2 },
              },
            ],
          },
        },
      },
    });
    const detail = await getInboxPullRequestDetail(fake, {
      owner: "acme",
      name: "app",
      number: 12,
    });
    expect(detail).toMatchObject({
      body: "Body",
      baseBranch: "main",
      headBranch: "feature",
      commitCount: 1,
      checkRuns: [{ name: "test", state: "success" }],
      commits: [{ sha: "abc1234def", author: { login: "octocat" }, authorName: "Octo" }],
    });
    expect(detail?.timeline.map((item) => [item.id, item.kind, item.reviewState])).toEqual([
      ["C1", "comment", null],
      ["R2", "review", "changes_requested"],
    ]);
    expect(detail?.timeline[1].inlineCommentCount).toBe(2);
  });
});

describe("listInboxPullRequestFiles", () => {
  it("pages until a short page and maps patches", async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({
      filename: `f${index}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "@@ -1 +1 @@",
    }));
    const fake = transport(null, [
      full,
      [{ filename: "img.png", status: "added", additions: 0, deletions: 0 }],
    ]);
    const result = await listInboxPullRequestFiles(fake, {
      owner: "acme",
      name: "app",
      number: 12,
    });
    expect(fake.restPaths).toEqual([
      "/repos/acme/app/pulls/12/files?per_page=100&page=1",
      "/repos/acme/app/pulls/12/files?per_page=100&page=2",
    ]);
    expect(result.truncated).toBe(false);
    expect(result.files).toHaveLength(101);
    expect(result.files[100]).toEqual({
      filename: "img.png",
      previousFilename: null,
      status: "added",
      additions: 0,
      deletions: 0,
      patch: null,
    });
  });

  it("reports truncation when every page is full", async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({
      filename: `f${index}.ts`,
      status: "modified",
      additions: 1,
      deletions: 0,
    }));
    const restJson = vi.fn(async (_path: string, schema: z.ZodType<unknown>) => schema.parse(full));
    const result = await listInboxPullRequestFiles(
      { graphql: vi.fn(), restJson } as unknown as GitHubInboxTransport,
      { owner: "acme", name: "app", number: 12 }
    );
    expect(restJson).toHaveBeenCalledTimes(10);
    expect(result.truncated).toBe(true);
  });
});
