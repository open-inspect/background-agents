import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BitbucketSourceControlProvider,
  deriveBitbucketPullRequestStatus,
  deriveBitbucketRepositoryId,
} from "./bitbucket-provider";
import { SourceControlProviderError } from "../errors";
import type { CredentialScope } from "../types";
import { createTestBackgroundTasks } from "../../background-tasks.test-support";
import { createRequestMetrics } from "../../db/instrumented-sql-database";

const mockFetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
vi.stubGlobal("fetch", mockFetch);

const API = "https://api.bitbucket.org/2.0";
const UUID = "{55c162b8-130a-4ceb-be30-66eeea25026b}";
/** ID of UUID, computed independently of the implementation. */
const PINNED_ID = 5_619_494_381_135_720;
const SHA = "3f86d92bcf870e87c30c42ff81732f14976d23c2";
const fakeConfig = { accessToken: "bb-test-token", workspace: "acme" };
const web = { owner: "acme", name: "web" };
const userAuth = { authType: "oauth", token: "user-token" } as const;
const scope: CredentialScope = { kind: "repositories", repositoryIds: [9001] };

const repositoryBody = {
  uuid: UUID,
  full_name: "acme/web",
  is_private: true,
  description: "Web app",
  mainbranch: { name: "main" },
};

const pullRequestBody = {
  id: 7,
  state: "OPEN",
  draft: false,
  source: { branch: { name: "feature/x" }, commit: { hash: "438b7d229d2e" } },
  destination: { branch: { name: "main" }, repository: { uuid: UUID } },
  links: {
    html: { href: "https://bitbucket.org/acme/web/pull-requests/7" },
    self: { href: `${API}/repositories/acme/web/pullrequests/7` },
  },
  created_on: "2026-12-16T11:27:54.637827+00:00",
  updated_on: "2026-12-16T22:29:31.724995+00:00",
  closed_on: null as string | null,
};

const notFound = () => Response.json({ type: "error" }, { status: 404 });

function reply(...responses: Response[]): void {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response);
}

/** A 200 response that sends part of a body and then fails, once `failure` rejects. */
function interruptedResponse(failure: Promise<never>): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"uuid":'));
        failure.catch((error: unknown) => controller.error(error));
      },
    })
  );
}

function createProvider(): BitbucketSourceControlProvider {
  return new BitbucketSourceControlProvider(fakeConfig);
}

function requestedUrls(): string[] {
  return mockFetch.mock.calls.map(([url]) => url);
}

/** Response fields a request asked for. Bitbucket omits the rest, including `next`. */
function requestedFields(call: number): string[] | undefined {
  return new URL(requestedUrls()[call]).searchParams.get("fields")?.split(",");
}

function requestHeaders(call = 0): Record<string, string> {
  return mockFetch.mock.calls[call][1].headers as Record<string, string>;
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("configuration", () => {
  it.each([
    [{ accessToken: "  ", workspace: "acme" }, "Bitbucket access token not configured."],
    [{ accessToken: "token", workspace: "  " }, "Bitbucket workspace not configured."],
  ])("rejects blank credentials %#", (config, message) => {
    const create = () => new BitbucketSourceControlProvider(config);
    expect(create).toThrow(SourceControlProviderError);
    expect(create).toThrow(message);
  });
});

describe("deriveBitbucketRepositoryId", () => {
  it("is pinned, because the IDs are persisted", async () => {
    await expect(deriveBitbucketRepositoryId(UUID)).resolves.toBe(PINNED_ID);
  });

  it("ignores braces and letter case", async () => {
    await expect(deriveBitbucketRepositoryId("55C162B8-130A-4CEB-BE30-66EEEA25026B")).resolves.toBe(
      PINNED_ID
    );
  });

  it("yields distinct positive safe integers", async () => {
    const ids = await Promise.all(
      Array.from({ length: 200 }, (_, index) =>
        deriveBitbucketRepositoryId(`{00000000-0000-4000-8000-${String(index).padStart(12, "0")}}`)
      )
    );
    expect(ids.every((id) => Number.isSafeInteger(id) && id > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("workspace boundary", () => {
  it("reports a repository in another workspace as inaccessible without a request", async () => {
    await expect(
      createProvider().checkRepositoryAccess({ owner: "atlassian", name: "public-repo" })
    ).resolves.toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses to use the token on a repository in another workspace", async () => {
    await expect(
      createProvider().getBranchHead({ owner: "other", name: "web", branch: "main" }, scope)
    ).rejects.toMatchObject({ errorType: "permanent", httpStatus: 403 });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("matches the workspace regardless of letter case", async () => {
    reply(Response.json(repositoryBody));
    const provider = new BitbucketSourceControlProvider({ ...fakeConfig, workspace: "Acme" });
    await expect(
      provider.checkRepositoryAccess({ owner: "ACME", name: "web" })
    ).resolves.not.toBeNull();
  });

  it("refuses dot segments instead of letting the URL resolve them", async () => {
    await expect(
      createProvider().checkRepositoryAccess({ owner: "acme", name: ".." })
    ).rejects.toMatchObject({ errorType: "permanent", httpStatus: 400 });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("getRepository", () => {
  it("maps slugs from full_name and authenticates with the caller's token", async () => {
    reply(Response.json({ ...repositoryBody, name: "My Web App" }));

    await expect(createProvider().getRepository(userAuth, web)).resolves.toEqual({
      owner: "acme",
      name: "web",
      fullName: "acme/web",
      defaultBranch: "main",
      isPrivate: true,
      providerRepoId: UUID,
    });
    expect(requestedUrls()[0]).toContain(`${API}/repositories/acme/web?`);
    expect(requestHeaders().Authorization).toBe("Bearer user-token");
  });

  it.each([
    [401, "permanent"],
    [403, "permanent"],
    [410, "permanent"],
    [429, "transient"],
    [503, "transient"],
  ])("classifies HTTP %i as %s", async (status, errorType) => {
    reply(Response.json({ type: "error" }, { status }));
    await expect(createProvider().getRepository(userAuth, web)).rejects.toMatchObject({
      name: "SourceControlProviderError",
      errorType,
      httpStatus: status,
    });
  });

  it("classifies transport failures as transient", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(createProvider().getRepository(userAuth, web)).rejects.toMatchObject({
      name: "SourceControlProviderError",
      errorType: "transient",
      message: "Failed to get repository: fetch failed",
    });
  });

  it("classifies a connection dropped partway through the body as transient", async () => {
    reply(interruptedResponse(Promise.reject(new TypeError("terminated"))));
    await expect(createProvider().getRepository(userAuth, web)).rejects.toMatchObject({
      name: "SourceControlProviderError",
      errorType: "transient",
      message: "Failed to get repository: terminated",
    });
  });

  it("keeps the status of an error response whose body cannot be read", async () => {
    const { body } = interruptedResponse(Promise.reject(new TypeError("terminated")));
    reply(new Response(body, { status: 403 }));
    await expect(createProvider().getRepository(userAuth, web)).rejects.toMatchObject({
      errorType: "permanent",
      httpStatus: 403,
    });
  });

  it("rejects a repository without a main branch instead of guessing one", async () => {
    reply(Response.json({ ...repositoryBody, mainbranch: null }));
    await expect(createProvider().getRepository(userAuth, web)).rejects.toThrow(
      "repository has no main branch"
    );
  });

  it("rejects an unexpected response shape", async () => {
    reply(Response.json({ ...repositoryBody, full_name: "acme" }));
    await expect(createProvider().getRepository(userAuth, web)).rejects.toMatchObject({
      errorType: "permanent",
      message: "Failed to get repository: unexpected response shape (full_name)",
    });
  });
});

describe("checkRepositoryAccess", () => {
  it("returns a numeric ID and lowercase identifiers", async () => {
    reply(Response.json({ ...repositoryBody, full_name: "Acme/Web" }));
    await expect(createProvider().checkRepositoryAccess(web)).resolves.toEqual({
      repoId: PINNED_ID,
      repoOwner: "acme",
      repoName: "web",
      defaultBranch: "main",
    });
    expect(requestHeaders().Authorization).toBe("Bearer bb-test-token");
  });

  it("returns null for a missing repository", async () => {
    reply(notFound());
    await expect(createProvider().checkRepositoryAccess(web)).resolves.toBeNull();
  });

  it("returns null for an empty repository", async () => {
    reply(Response.json({ ...repositoryBody, mainbranch: null }));
    await expect(createProvider().checkRepositoryAccess(web)).resolves.toBeNull();
  });

  it("accepts a public repository the token can write to", async () => {
    reply(
      Response.json({ ...repositoryBody, is_private: false }),
      Response.json({ values: [{ uuid: UUID }] })
    );
    await expect(createProvider().checkRepositoryAccess(web)).resolves.toMatchObject({
      repoId: PINNED_ID,
    });
    const url = new URL(requestedUrls()[1]);
    expect(url.pathname).toBe("/2.0/repositories/acme");
    expect(url.searchParams.get("role")).toBe("contributor");
    expect(url.searchParams.get("q")).toBe(`uuid="${UUID}"`);
  });

  it("returns null for a public repository the token can only read", async () => {
    reply(Response.json({ ...repositoryBody, is_private: false }), Response.json({ values: [] }));
    await expect(createProvider().checkRepositoryAccess(web)).resolves.toBeNull();
  });

  it("does not report a failed permission check as missing access", async () => {
    reply(
      Response.json({ ...repositoryBody, is_private: false }),
      Response.json({ type: "error" }, { status: 503 })
    );
    await expect(createProvider().checkRepositoryAccess(web)).rejects.toMatchObject({
      errorType: "transient",
    });
  });

  it("throws on a 403, which means the token lacks a scope", async () => {
    reply(Response.json({ type: "error" }, { status: 403 }));
    await expect(createProvider().checkRepositoryAccess(web)).rejects.toMatchObject({
      errorType: "permanent",
      httpStatus: 403,
    });
  });
});

describe("listRepositories", () => {
  it("follows every page and skips empty repositories", async () => {
    const next = `${API}/repositories/acme?page=2`;
    reply(
      Response.json({ values: [repositoryBody], next }),
      Response.json({
        values: [
          { ...repositoryBody, uuid: "{b}", full_name: "acme/empty", mainbranch: null },
          { ...repositoryBody, uuid: "{c}", full_name: "acme/docs", description: null },
        ],
      })
    );

    const repositories = await createProvider().listRepositories();

    expect(repositories).toEqual([
      {
        id: PINNED_ID,
        owner: "acme",
        name: "web",
        fullName: "acme/web",
        description: "Web app",
        private: true,
        archived: false,
        defaultBranch: "main",
      },
      expect.objectContaining({ fullName: "acme/docs", description: null }),
    ]);
    expect(requestedUrls()[0]).toContain(`${API}/repositories/acme?pagelen=100`);
    expect(requestedUrls()[1]).toBe(next);
    expect(requestedFields(0)).toContain("next");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("omits public repositories the token cannot write to", async () => {
    const isPublic = { ...repositoryBody, is_private: false };
    reply(
      Response.json({
        values: [
          repositoryBody,
          { ...isPublic, uuid: "{b}", full_name: "acme/website" },
          { ...isPublic, uuid: "{c}", full_name: "acme/sdk" },
        ],
      }),
      Response.json({ values: [{ uuid: "{c}" }] })
    );
    const repositories = await createProvider().listRepositories();
    expect(repositories.map((repository) => repository.fullName)).toEqual(["acme/web", "acme/sdk"]);
    expect(new URL(requestedUrls()[1]).searchParams.get("role")).toBe("contributor");
    expect(requestedFields(1)).toContain("next");
  });

  it("never sends the token to a pagination link outside the API", async () => {
    reply(
      Response.json({ values: [], next: "https://api.bitbucket.org.example.com/2.0/repositories" })
    );
    await expect(createProvider().listRepositories()).rejects.toMatchObject({
      errorType: "permanent",
      message: "Failed to list repositories: unexpected pagination link",
    });
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});

describe("redirects", () => {
  it("fails instead of sending the token on to the redirect target", async () => {
    reply(new Response(null, { status: 302, headers: { Location: "https://other.example.com" } }));
    await expect(createProvider().checkRepositoryAccess(web)).rejects.toMatchObject({
      errorType: "permanent",
      httpStatus: 302,
    });
    expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});

describe("listBranches", () => {
  it("returns branch names from every page", async () => {
    reply(
      Response.json({
        values: [{ name: "main" }],
        next: `${API}/repositories/acme/web/refs/branches?page=2`,
      }),
      Response.json({ values: [{ name: "feature/x" }] })
    );
    const result = await createProvider().listBranches(web, {
      backgroundTasks: createTestBackgroundTasks(),
      metrics: createRequestMetrics(),
    });
    expect(result.branches).toEqual([{ name: "main" }, { name: "feature/x" }]);
    expect(requestedFields(0)).toContain("next");
  });
});

describe("getBranchHead", () => {
  it("encodes branch names containing a slash", async () => {
    reply(Response.json({ target: { hash: SHA } }));
    await expect(
      createProvider().getBranchHead({ ...web, branch: "feature/x" }, scope)
    ).resolves.toBe(SHA);
    expect(requestedUrls()[0]).toBe(
      `${API}/repositories/acme/web/refs/branches/feature%2Fx?fields=target.hash`
    );
  });

  it("returns null only for a confirmed missing branch", async () => {
    reply(notFound(), Response.json({ type: "error" }, { status: 429 }));
    const provider = createProvider();
    await expect(provider.getBranchHead({ ...web, branch: "gone" }, scope)).resolves.toBeNull();
    await expect(provider.getBranchHead({ ...web, branch: "main" }, scope)).rejects.toMatchObject({
      errorType: "transient",
    });
  });
});

describe("resolveCommit", () => {
  it.each([
    ["a branch containing a slash", "feature/x", "feature%2Fx"],
    ["a tag", "v1.2.0", "v1.2.0"],
    ["an abbreviated commit", SHA.slice(0, 12), SHA.slice(0, 12)],
  ])("resolves %s in one request", async (_case, ref, encodedRef) => {
    reply(Response.json({ values: [{ hash: SHA }] }));
    await expect(createProvider().resolveCommit({ ...web, ref }, scope)).resolves.toEqual({
      sha: SHA,
    });
    expect(requestedUrls()).toEqual([
      `${API}/repositories/acme/web/commits/${encodedRef}?pagelen=1&fields=values.hash`,
    ]);
  });

  it.each([
    ["the ref does not exist", notFound],
    ["the ref has no commits", () => Response.json({ values: [] })],
  ])("returns null when %s", async (_case, response) => {
    reply(response());
    await expect(
      createProvider().resolveCommit({ ...web, ref: "missing" }, scope)
    ).resolves.toBeNull();
  });

  it("does not report a failed lookup as a missing ref", async () => {
    reply(Response.json({ type: "error" }, { status: 429 }));
    await expect(
      createProvider().resolveCommit({ ...web, ref: "main" }, scope)
    ).rejects.toMatchObject({ errorType: "transient", httpStatus: 429 });
  });
});

describe("createPullRequest", () => {
  const config = {
    repository: {
      owner: "acme",
      name: "web",
      fullName: "acme/web",
      defaultBranch: "main",
      isPrivate: true,
      providerRepoId: UUID,
    },
    title: "Add x",
    body: "Details",
    sourceBranch: "feature/x",
    targetBranch: "main",
  };

  const noneOpen = () => Response.json({ values: [] });

  it("posts the pull request as the caller and maps the response", async () => {
    reply(noneOpen(), Response.json({ ...pullRequestBody, draft: true }, { status: 201 }));

    const result = await createProvider().createPullRequest(userAuth, { ...config, draft: true });

    const [url, init] = mockFetch.mock.calls[1];
    expect(url).toBe(`${API}/repositories/acme/web/pullrequests`);
    expect(init.method).toBe("POST");
    expect(requestHeaders(1)).toMatchObject({
      Authorization: "Bearer user-token",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      title: "Add x",
      description: "Details",
      source: { branch: { name: "feature/x" } },
      destination: { branch: { name: "main" } },
      draft: true,
    });
    expect(result).toEqual({
      id: 7,
      webUrl: "https://bitbucket.org/acme/web/pull-requests/7",
      apiUrl: `${API}/repositories/acme/web/pullrequests/7`,
      lifecycleState: "open",
      isDraft: true,
      sourceBranch: "feature/x",
      targetBranch: "main",
      repositoryExternalId: UUID,
      providerUpdatedAt: Date.parse(pullRequestBody.updated_on),
    });
  });

  it("creates the pull request without unsupported labels and reviewers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    reply(noneOpen(), Response.json(pullRequestBody, { status: 201 }));

    await createProvider().createPullRequest(userAuth, {
      ...config,
      labels: ["agent"],
      reviewers: ["sam"],
    });

    const body = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(body).not.toHaveProperty("labels");
    expect(body).not.toHaveProperty("reviewers");
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("rejects an unknown state as schema drift", async () => {
    reply(noneOpen(), Response.json({ ...pullRequestBody, state: "ARCHIVED" }, { status: 201 }));
    await expect(createProvider().createPullRequest(userAuth, config)).rejects.toMatchObject({
      errorType: "permanent",
      message: "Failed to create pull request: unexpected response shape (state)",
    });
  });

  it("refuses to overwrite a pull request that is already open", async () => {
    reply(Response.json({ values: [{ id: 7 }] }));
    await expect(createProvider().createPullRequest(userAuth, config)).rejects.toMatchObject({
      errorType: "permanent",
      httpStatus: 409,
      message: "Failed to create pull request: #7 is already open from 'feature/x' to 'main'",
    });
    expect(mockFetch).toHaveBeenCalledOnce();
    const url = new URL(requestedUrls()[0]);
    expect(url.pathname).toBe("/2.0/repositories/acme/web/pullrequests");
    expect(url.searchParams.get("q")).toBe(
      `state="OPEN" AND source.repository.uuid="${UUID}" AND source.branch.name="feature/x" AND destination.branch.name="main"`
    );
    expect(requestHeaders().Authorization).toBe("Bearer user-token");
  });

  it("does not create a pull request when the check for an open one fails", async () => {
    reply(Response.json({ type: "error" }, { status: 503 }));
    await expect(createProvider().createPullRequest(userAuth, config)).rejects.toMatchObject({
      errorType: "transient",
      httpStatus: 503,
    });
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});

describe("deriveBitbucketPullRequestStatus", () => {
  it.each([
    [{ state: "OPEN" }, { lifecycleState: "open", isDraft: false }],
    [
      { state: "OPEN", draft: true },
      { lifecycleState: "open", isDraft: true },
    ],
    [
      { state: "MERGED", draft: true },
      { lifecycleState: "merged", isDraft: false },
    ],
    [
      { state: "DECLINED", draft: true },
      { lifecycleState: "closed", isDraft: false },
    ],
    [{ state: "SUPERSEDED" }, { lifecycleState: "closed", isDraft: false }],
  ] as const)("maps %o", (data, expected) => {
    expect(deriveBitbucketPullRequestStatus(data)).toEqual(expected);
  });
});

describe("getPullRequest", () => {
  const closedOn = "2026-12-16T22:29:31.661412+00:00";

  it("maps a merged pull request with its full head commit", async () => {
    reply(
      Response.json({
        ...pullRequestBody,
        source: { ...pullRequestBody.source, commit: { hash: SHA } },
        state: "MERGED",
        closed_on: closedOn,
      })
    );

    const snapshot = await createProvider().getPullRequest({ ...web, number: 7 }, scope);

    expect(snapshot).toEqual({
      number: 7,
      url: "https://bitbucket.org/acme/web/pull-requests/7",
      lifecycleState: "merged",
      isDraft: false,
      headBranch: "feature/x",
      baseBranch: "main",
      headSha: SHA,
      repoOwner: "acme",
      repoName: "web",
      repositoryExternalId: UUID,
      providerCreatedAt: Date.parse(pullRequestBody.created_on),
      providerUpdatedAt: Date.parse(pullRequestBody.updated_on),
      mergedAt: Date.parse(closedOn),
      closedAt: Date.parse(closedOn),
    });
    expect(requestedUrls()[0]).toBe(
      `${API}/repositories/acme/web/pullrequests/7?fields=%2Bclosed_on,%2Bsource.commit.date`
    );
  });

  it.each([
    ["abbreviated", { hash: "438b7d229d2e" }],
    ["missing", null],
  ])("leaves out a head commit that is %s", async (_case, commit) => {
    reply(Response.json({ ...pullRequestBody, source: { ...pullRequestBody.source, commit } }));
    const snapshot = await createProvider().getPullRequest({ ...web, number: 7 }, scope);
    expect(snapshot.headSha).toBeUndefined();
  });

  it("does not report a queued pull request as closed", async () => {
    reply(Response.json({ ...pullRequestBody, closed_on: closedOn }));
    const snapshot = await createProvider().getPullRequest({ ...web, number: 7 }, scope);
    expect(snapshot).toMatchObject({ lifecycleState: "open" });
    expect(snapshot.closedAt).toBeUndefined();
    expect(snapshot.mergedAt).toBeUndefined();
  });

  it("does not report a declined pull request as merged", async () => {
    reply(Response.json({ ...pullRequestBody, state: "DECLINED", closed_on: closedOn }));
    const snapshot = await createProvider().getPullRequest({ ...web, number: 7 }, scope);
    expect(snapshot.closedAt).toBe(Date.parse(closedOn));
    expect(snapshot.mergedAt).toBeUndefined();
  });

  it("finds a renamed repository by UUID and retries once", async () => {
    reply(
      notFound(),
      Response.json({ ...repositoryBody, full_name: "acme/web-next" }),
      Response.json(pullRequestBody)
    );
    const snapshot = await createProvider().getPullRequest(
      { ...web, number: 7, repositoryExternalId: UUID },
      scope
    );
    expect(snapshot).toMatchObject({ repoOwner: "acme", repoName: "web-next" });
    expect(requestedUrls()[1]).toContain(
      `${API}/repositories/acme/%7B55c162b8-130a-4ceb-be30-66eeea25026b%7D?`
    );
    expect(requestedUrls()[2]).toContain("/repositories/acme/web-next/pullrequests/7");
  });

  describe("when another repository has taken the old name", () => {
    const unrelated = () =>
      Response.json({
        ...pullRequestBody,
        source: { ...pullRequestBody.source, branch: { name: "unrelated" } },
        destination: { ...pullRequestBody.destination, repository: { uuid: "{other}" } },
      });
    const read = (repositoryExternalId = UUID) =>
      createProvider().getPullRequest({ ...web, number: 7, repositoryExternalId }, scope);

    it("reads the pull request from the renamed repository", async () => {
      reply(
        unrelated(),
        Response.json({ ...repositoryBody, full_name: "acme/web-next" }),
        Response.json(pullRequestBody)
      );
      await expect(read()).resolves.toMatchObject({
        repoName: "web-next",
        headBranch: "feature/x",
        repositoryExternalId: UUID,
      });
      expect(requestedUrls()[2]).toContain("/repositories/acme/web-next/pullrequests/7");
    });

    it("fails instead of returning the other pull request when the UUID is gone", async () => {
      reply(unrelated(), notFound());
      await expect(read()).rejects.toMatchObject({
        errorType: "permanent",
        httpStatus: 404,
        message: "Failed to get pull request: 'acme/web' is now a different repository",
      });
    });

    it("does not retry again when the resolved location is also another repository", async () => {
      reply(unrelated(), Response.json(repositoryBody), unrelated());
      await expect(read()).rejects.toMatchObject({ errorType: "permanent", httpStatus: 404 });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("ignores braces and letter case when comparing UUIDs", async () => {
      reply(Response.json(pullRequestBody));
      await expect(read(UUID.replace(/[{}]/g, "").toUpperCase())).resolves.toMatchObject({
        repoName: "web",
      });
      expect(mockFetch).toHaveBeenCalledOnce();
    });
  });

  it("looks up a UUID stored without braces in the form the API accepts", async () => {
    reply(notFound(), Response.json(repositoryBody), Response.json(pullRequestBody));
    await createProvider().getPullRequest(
      { ...web, number: 7, repositoryExternalId: "55C162B8-130A-4CEB-BE30-66EEEA25026B" },
      scope
    );
    expect(requestedUrls()[1]).toContain(
      "/repositories/acme/%7B55c162b8-130a-4ceb-be30-66eeea25026b%7D?"
    );
  });

  it("finds a repository by UUID when its workspace was renamed", async () => {
    reply(Response.json(repositoryBody), Response.json(pullRequestBody));
    const snapshot = await createProvider().getPullRequest(
      { owner: "acme-old", name: "web", number: 7, repositoryExternalId: UUID },
      scope
    );
    expect(snapshot).toMatchObject({ repoOwner: "acme", repoName: "web" });
    expect(requestedUrls()).toEqual([
      expect.stringContaining("/repositories/acme/%7B55c162b8-130a-4ceb-be30-66eeea25026b%7D?"),
      expect.stringContaining("/repositories/acme/web/pullrequests/7"),
    ]);
  });

  it.each([
    ["is not in the workspace", UUID, 1],
    ["is unknown", undefined, 0],
  ])("refuses an owner outside the workspace when the UUID %s", async (_case, uuid, requests) => {
    reply(notFound());
    await expect(
      createProvider().getPullRequest(
        { owner: "other", name: "web", number: 7, repositoryExternalId: uuid },
        scope
      )
    ).rejects.toMatchObject({ errorType: "permanent", httpStatus: 403 });
    expect(mockFetch).toHaveBeenCalledTimes(requests);
  });

  it("surfaces a failed UUID lookup instead of the original 404", async () => {
    reply(notFound(), Response.json({ type: "error" }, { status: 429 }));
    await expect(
      createProvider().getPullRequest({ ...web, number: 7, repositoryExternalId: UUID }, scope)
    ).rejects.toMatchObject({ errorType: "transient", httpStatus: 429 });
  });

  it("surfaces a UUID lookup dropped partway instead of the original 404", async () => {
    reply(notFound(), interruptedResponse(Promise.reject(new TypeError("terminated"))));
    await expect(
      createProvider().getPullRequest({ ...web, number: 7, repositoryExternalId: UUID }, scope)
    ).rejects.toMatchObject({ errorType: "transient" });
  });

  it("surfaces the original 404 when the workspace no longer has the UUID", async () => {
    reply(notFound(), notFound());
    await expect(
      createProvider().getPullRequest({ ...web, number: 7, repositoryExternalId: UUID }, scope)
    ).rejects.toMatchObject({
      httpStatus: 404,
      message: expect.stringContaining("Failed to get pull request"),
    });
  });

  it("surfaces the original 404 when the UUID lookup has a malformed body", async () => {
    reply(notFound(), Response.json({ uuid: UUID }));
    await expect(
      createProvider().getPullRequest({ ...web, number: 7, repositoryExternalId: UUID }, scope)
    ).rejects.toMatchObject({ httpStatus: 404 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("listTree", () => {
  const file = (path: string, attributes: string[] = [], size = 10) => ({
    path,
    type: "commit_file",
    attributes,
    size,
  });
  const directoryMetadata = () => Response.json({ type: "commit_directory" });

  it("maps files, directories, symlinks and submodules", async () => {
    reply(
      Response.json({
        values: [
          { path: "bin", type: "commit_directory" },
          file("bin/run", ["executable"], 44),
          file("link", ["link"]),
          file("vendor", ["subrepository"]),
        ],
      })
    );
    const tree = await createProvider().listTree({ ...web, commitSha: SHA }, scope);
    expect(tree.truncated).toBe(false);
    expect(tree.entries).toEqual([
      {
        path: "bin",
        type: "directory",
        blobId: `${SHA}:bin`,
        sizeBytes: null,
        executable: false,
      },
      {
        path: "bin/run",
        type: "file",
        blobId: `${SHA}:bin/run`,
        sizeBytes: 44,
        executable: true,
      },
      expect.objectContaining({ path: "link", type: "other" }),
      expect.objectContaining({ path: "vendor", type: "other" }),
    ]);
    const url = new URL(requestedUrls()[0]);
    expect(url.pathname).toBe(`/2.0/repositories/acme/web/src/${SHA}/`);
    expect(url.searchParams.get("max_depth")).toBe("20");
    expect(requestedFields(0)).toContain("next");
  });

  it("scopes the listing to an encoded subdirectory", async () => {
    reply(directoryMetadata(), Response.json({ values: [file("my skills/a/SKILL.md")] }));
    const tree = await createProvider().listTree(
      { ...web, commitSha: SHA, path: "my skills/a" },
      scope
    );
    expect(tree.entries).toHaveLength(1);
    expect(requestedUrls()).toEqual([
      `${API}/repositories/acme/web/src/${SHA}/my%20skills/a?format=meta&fields=type`,
      expect.stringContaining(`/src/${SHA}/my%20skills/a/?`),
    ]);
  });

  it("returns an empty tree for a missing subdirectory", async () => {
    reply(notFound());
    await expect(
      createProvider().listTree({ ...web, commitSha: SHA, path: "missing" }, scope)
    ).resolves.toEqual({ entries: [], truncated: false });
  });

  it("returns an empty tree when the subdirectory is a file", async () => {
    reply(Response.json({ type: "commit_file" }));
    await expect(
      createProvider().listTree({ ...web, commitSha: SHA, path: "skills/a/SKILL.md" }, scope)
    ).resolves.toEqual({ entries: [], truncated: false });
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("does not report a failed subdirectory check as an empty tree", async () => {
    reply(Response.json({ type: "error" }, { status: 503 }));
    await expect(
      createProvider().listTree({ ...web, commitSha: SHA, path: "skills" }, scope)
    ).rejects.toMatchObject({ errorType: "transient", httpStatus: 503 });
  });

  it("does not report a subdirectory that disappears partway as empty", async () => {
    reply(
      directoryMetadata(),
      Response.json({
        values: [file("skills/SKILL.md")],
        next: `${API}/repositories/acme/web/src/${SHA}/skills/?page=2`,
      }),
      notFound()
    );
    await expect(
      createProvider().listTree({ ...web, commitSha: SHA, path: "skills" }, scope)
    ).rejects.toMatchObject({ errorType: "permanent", httpStatus: 404 });
  });

  it("reports a listing that times out as truncated", async () => {
    reply(
      Response.json({
        values: [file("a")],
        next: `${API}/repositories/acme/web/src/${SHA}/?page=2`,
      }),
      new Response("timed out", { status: 555 })
    );
    const tree = await createProvider().listTree({ ...web, commitSha: SHA }, scope);
    expect(tree.truncated).toBe(true);
    expect(tree.entries).toHaveLength(1);
  });

  it("reports a directory at the depth limit as truncated, relative to the subdirectory", async () => {
    const deep = (levels: number) => Array.from({ length: levels }, () => "d").join("/");
    reply(
      directoryMetadata(),
      Response.json({ values: [{ path: `skills/${deep(19)}`, type: "commit_directory" }] }),
      directoryMetadata(),
      Response.json({ values: [{ path: `skills/${deep(20)}`, type: "commit_directory" }] })
    );
    const provider = createProvider();
    const config = { ...web, commitSha: SHA, path: "skills" };
    await expect(provider.listTree(config, scope)).resolves.toMatchObject({ truncated: false });
    await expect(provider.listTree(config, scope)).resolves.toMatchObject({ truncated: true });
  });

  it("stops at the page cap and reports truncation", async () => {
    mockFetch.mockImplementation(async () =>
      Response.json({
        values: [file("a")],
        next: `${API}/repositories/acme/web/src/${SHA}/?page=again`,
      })
    );
    const tree = await createProvider().listTree({ ...web, commitSha: SHA }, scope);
    expect(tree.truncated).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(20);
  });
});

describe("readBlob", () => {
  it("reads the bytes of a listed file at its commit", async () => {
    reply(new Response("hello"));
    const bytes = await createProvider().readBlob(
      { ...web, blobId: `${SHA}:docs/a b:c.md`, maxBytes: 100 },
      scope
    );
    expect(new TextDecoder().decode(bytes)).toBe("hello");
    expect(requestedUrls()[0]).toBe(`${API}/repositories/acme/web/src/${SHA}/docs/a%20b%3Ac.md`);
  });

  it("refuses a blob over the byte limit", async () => {
    reply(new Response("too long"));
    await expect(
      createProvider().readBlob({ ...web, blobId: `${SHA}:a`, maxBytes: 3 }, scope)
    ).rejects.toMatchObject({ errorType: "permanent", httpStatus: 413 });
  });

  it("times out while the body is stalled", async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    try {
      mockFetch.mockImplementationOnce(async (_url, init) =>
        interruptedResponse(
          new Promise<never>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          })
        )
      );
      const read = createProvider().readBlob({ ...web, blobId: `${SHA}:a`, maxBytes: 100 }, scope);
      const expectation = expect(read).rejects.toMatchObject({
        name: "SourceControlProviderError",
        errorType: "transient",
      });
      // Let the headers arrive before the timeout fires.
      await new Promise((resolve) => setTimeout(resolve, 0));
      timeout.abort(new DOMException("The operation timed out", "TimeoutError"));
      await expectation;
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("does not follow the Git LFS redirect", async () => {
    reply(new Response(null, { status: 301, headers: { Location: "https://media.example.com" } }));
    await expect(
      createProvider().readBlob({ ...web, blobId: `${SHA}:big.bin`, maxBytes: 100 }, scope)
    ).rejects.toThrow("big.bin is stored in Git LFS");
    expect(mockFetch.mock.calls[0][1].redirect).toBe("manual");
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it.each(["no-separator", `${SHA}:`, `${SHA}:docs/../../secrets`])(
    "rejects the invalid blob ID %s",
    async (blobId) => {
      await expect(
        createProvider().readBlob({ ...web, blobId, maxBytes: 100 }, scope)
      ).rejects.toMatchObject({ errorType: "permanent" });
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );
});

describe("createCommitStatus", () => {
  it("is explicitly unsupported", async () => {
    await expect(createProvider().createCommitStatus()).rejects.toMatchObject({
      errorType: "permanent",
      message: "Commit statuses are not supported for Bitbucket",
    });
  });
});

describe("git credentials", () => {
  it("returns the deployment-wide token even for a narrowed scope", async () => {
    await expect(createProvider().generatePushAuth(scope)).resolves.toEqual({
      authType: "token",
      token: "bb-test-token",
    });
  });

  it("returns credential-helper auth with an hourly refresh", async () => {
    vi.useFakeTimers({ now: 1_000 });
    try {
      await expect(createProvider().generateCredentialHelperAuth(scope)).resolves.toEqual({
        username: "x-token-auth",
        password: "bb-test-token",
        expiresAtEpochMs: 1_000 + 60 * 60 * 1000,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("buildManualPullRequestUrl", () => {
  it("encodes both branch names", () => {
    expect(
      createProvider().buildManualPullRequestUrl({
        ...web,
        sourceBranch: "feature/a&b",
        targetBranch: "main",
      })
    ).toBe("https://bitbucket.org/acme/web/pull-requests/new?source=feature%2Fa%26b&dest=main");
  });
});

describe("buildGitPushSpec", () => {
  const config = {
    ...web,
    sourceRef: "HEAD",
    targetBranch: "feature/x",
    auth: { authType: "token", token: "secret" },
  } as const;

  it("builds a push spec and keeps the token out of the redacted URL", () => {
    expect(createProvider().buildGitPushSpec(config)).toEqual({
      remoteUrl: "https://x-token-auth:secret@bitbucket.org/acme/web.git",
      redactedRemoteUrl: "https://x-token-auth:<redacted>@bitbucket.org/acme/web.git",
      refspec: "HEAD:refs/heads/feature/x",
      targetBranch: "feature/x",
      repoOwner: "acme",
      repoName: "web",
      force: false,
    });
  });

  it("supports force push", () => {
    expect(createProvider().buildGitPushSpec({ ...config, force: true }).force).toBe(true);
  });
});
