import { TEST_MODELS } from "@open-inspect/shared/models";
import { buildServiceAuthHeaders } from "@open-inspect/shared/service-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import type { WorkerBindings } from "../../src/cloudflare/platform";
import {
  getInstallationTokenCacheKey,
  INSTALLATION_TOKEN_CACHE_MAX_AGE_MS,
  type InstallationTokenPermissions,
} from "../../src/auth/github-app";
import { REVIEWER_TOKEN_PERMISSIONS } from "../../src/routes/github-reviewer-token";
import { AutomationStore } from "../../src/db/automation-store";
import { SessionIndexStore } from "../../src/db/session-index";
import { UserStore } from "../../src/db/user-store";
import { TeamStore } from "../../src/db/teams";
import { TeamRepositoryGrantStore } from "../../src/db/team-repository-grants";
import { GitHubSourceControlProvider } from "../../src/source-control/providers/github-provider";
import { cleanD1Tables } from "./cleanup";
import { makeAutomation } from "./invocation-fixtures";
import {
  initNamedSession,
  queryDO,
  routeRequest,
  seedActiveUser,
  seedMessage,
  seedSandboxAuth,
  serviceFetch,
} from "./helpers";

/** The reviewed repository: the helper's default session repository. */
const REVIEWED_REPO_ID = 12345;

/**
 * A token already in the installation-token cache for the reviewed repository,
 * so the route answers without an installation-token exchange. The integration
 * outbound service throws on any unexpected request, so a route that reached for
 * the wrong App's credential, or a wider scope, would fail loudly rather than
 * return the wrong token.
 */
async function cacheInstallationToken(
  appId: string,
  installationId: string,
  token: string,
  permissions?: InstallationTokenPermissions
): Promise<void> {
  const now = Date.now();
  const key = await getInstallationTokenCacheKey(
    { appId, installationId, privateKey: "" },
    { kind: "repositories", repositoryIds: [REVIEWED_REPO_ID] },
    permissions
  );
  await env.REPOS_CACHE.put(
    key,
    JSON.stringify({
      token,
      expiresAtEpochMs: now + INSTALLATION_TOKEN_CACHE_MAX_AGE_MS,
      cachedAtEpochMs: now,
    })
  );
}

/** A reviewer App token cached under the narrowed permissions the route requests. */
function cacheReviewerToken(appId: string, installationId: string, token: string): Promise<void> {
  return cacheInstallationToken(appId, installationId, token, REVIEWER_TOKEN_PERMISSIONS);
}

/** An RSA key the token exchange can sign the App JWT with. */
async function generatePkcs8PrivateKey(): Promise<string> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer;
  const encoded = btoa(String.fromCharCode(...new Uint8Array(exported)));
  return `-----BEGIN PRIVATE KEY-----\n${encoded}\n-----END PRIVATE KEY-----`;
}

function withReviewerApp(appId: string, installationId: string): WorkerBindings {
  return {
    ...env,
    GITHUB_REVIEWER_APP_ID: appId,
    GITHUB_REVIEWER_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
    GITHUB_REVIEWER_APP_INSTALLATION_ID: installationId,
  };
}

/** Request the reviewer token for `repository`; null omits the query parameter. */
function fetchReviewToken(
  sessionName: string,
  token: string,
  bindings: WorkerBindings,
  repository: string | null = "acme/web-app"
) {
  const query = repository === null ? "" : `?${new URLSearchParams({ repository })}`;
  return routeRequest(
    new Request(`http://localhost/sessions/${sessionName}/review-token${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    bindings,
    createExecutionContext()
  );
}

/** Observe outbound requests so a refusal can prove it never reached the token exchange. */
function spyOnTokenExchange() {
  const actualFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(actualFetch);
  return () => spy.mock.calls.filter(([input]) => String(input).includes("/access_tokens"));
}

/**
 * A GitHub bot session whose own sandbox holds `sandbox-token`. The scalar repository mirrors the
 * primary member, as production writes it.
 */
async function githubBotSession(
  sessionName: string,
  repositories?: Array<{ repoOwner: string; repoName: string; repoId: number; baseBranch: string }>
) {
  const primary = repositories?.[0];
  const { stub } = await initNamedSession(sessionName, {
    spawnSource: "github-bot",
    githubReview: true,
    repositories,
    ...(primary
      ? { repoOwner: primary.repoOwner, repoName: primary.repoName, repoId: primary.repoId }
      : {}),
  });
  await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
  await seedPrompt(stub, BOT_PROMPT);
  return stub;
}

/** The GitHub bot's own review prompt: a `github:` actor's prompt with the `github` source. */
const BOT_PROMPT = { userId: "github:1001", source: "github" } as const;

let seededPrompts = 0;

/**
 * Seed one prompt into the session runtime, authored by a participant with `userId` (bare for
 * a web user, `ns:id` for a bot-asserted actor). A processing prompt first completes any other.
 */
async function seedPrompt(
  stub: DurableObjectStub,
  prompt: { userId: string; source: string; status?: "processing" | "completed" }
): Promise<void> {
  const n = ++seededPrompts;
  const status = prompt.status ?? "processing";
  if (status === "processing") {
    await queryDO(stub, "UPDATE messages SET status = 'completed' WHERE status = 'processing'");
  }
  await queryDO(
    stub,
    "INSERT INTO participants (id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
    `review-token-participant-${n}`,
    prompt.userId,
    n
  );
  await seedMessage(stub, {
    id: `review-token-prompt-${n}`,
    authorId: `review-token-participant-${n}`,
    content: "Prompt",
    source: prompt.source,
    status,
    createdAt: n,
    startedAt: n,
  });
}

describe("reviewer app token broker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    await cleanD1Tables();
  });

  it("mints the reviewer App's token for the named repository alone, not the primary", async () => {
    const suffix = `${Date.now()}`;
    const sessionName = `review-token-${suffix}`;
    const privateKey = await generatePkcs8PrivateKey();
    const actualFetch = globalThis.fetch;
    const exchange = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `https://api.github.com/app/installations/ri-${suffix}/access_tokens`) {
        const jwt = new Headers(init?.headers).get("Authorization")!.split(" ")[1];
        const claims = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
        expect(claims.iss).toBe(`reviewer-${suffix}`);
        expect(init?.method).toBe("POST");
        // The session's primary is a context repository the reviewer App need not cover.
        // Only the review POST's permission is requested, whatever the installation grants.
        expect(JSON.parse(String(init?.body))).toEqual({
          repository_ids: [REVIEWED_REPO_ID],
          permissions: { pull_requests: "write" },
        });
        return Response.json({
          token: "reviewer-installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      return actualFetch(input, init);
    });
    // The main App's credential is configured too, and would mint a different
    // token: the review POST must be authenticated as the reviewer App.
    await cacheInstallationToken(`main-${suffix}`, `mi-${suffix}`, "main-installation-token");

    // An environment launch orders members by the environment, so the reviewed repository
    // need not be the primary.
    await githubBotSession(sessionName, [
      { repoOwner: "acme", repoName: "shared-config", repoId: 67890, baseBranch: "main" },
      { repoOwner: "acme", repoName: "web-app", repoId: REVIEWED_REPO_ID, baseBranch: "main" },
    ]);

    const response = await fetchReviewToken(
      sessionName,
      "sandbox-token",
      {
        ...withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`),
        GITHUB_REVIEWER_APP_PRIVATE_KEY: privateKey,
        GITHUB_APP_ID: `main-${suffix}`,
        GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
        GITHUB_APP_INSTALLATION_ID: `mi-${suffix}`,
      },
      "ACME/Web-App"
    );

    expect(
      exchange.mock.calls.some(([input]) =>
        String(input).includes(`/installations/ri-${suffix}/access_tokens`)
      )
    ).toBe(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.json()).toEqual({ token: "reviewer-installation-token" });
  });

  it("never serves a broader-permission token cached for the same repository", async () => {
    const suffix = `narrow-${Date.now()}`;
    const sessionName = `review-token-${suffix}`;
    // Same App, installation and repository, but minted with the installation's full grant.
    await cacheInstallationToken(`reviewer-${suffix}`, `ri-${suffix}`, "broad-installation-token");
    const actualFetch = globalThis.fetch;
    const exchange = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `https://api.github.com/app/installations/ri-${suffix}/access_tokens`) {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          permissions: { pull_requests: "write" },
        });
        return Response.json({
          token: "narrow-installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      return actualFetch(input, init);
    });
    await githubBotSession(sessionName);

    const response = await fetchReviewToken(sessionName, "sandbox-token", {
      ...withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`),
      GITHUB_REVIEWER_APP_PRIVATE_KEY: await generatePkcs8PrivateKey(),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ token: "narrow-installation-token" });
    expect(
      exchange.mock.calls.filter(([input]) => String(input).includes("/access_tokens"))
    ).toHaveLength(1);
  });

  it("rejects a request that does not name a repository", async () => {
    const suffix = `unnamed-${Date.now()}`;
    await githubBotSession(`review-token-${suffix}`);

    for (const repository of [null, "", "web-app", "acme/", "/web-app"]) {
      const response = await fetchReviewToken(
        `review-token-${suffix}`,
        "sandbox-token",
        withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`),
        repository
      );
      expect(response.status, String(repository)).toBe(400);
    }
  });

  it("refuses a repository that is not a member of the session", async () => {
    const suffix = `non-member-${Date.now()}`;
    // Cached for the member repository, so only the membership check stands between the
    // request and a token.
    await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
    await githubBotSession(`review-token-${suffix}`);
    const exchanges = spyOnTokenExchange();

    const response = await fetchReviewToken(
      `review-token-${suffix}`,
      "sandbox-token",
      withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`),
      "acme/other-repo"
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.text()).not.toContain("reviewer-installation-token");
    expect(exchanges()).toEqual([]);
  });

  it("refuses a GitHub bot session that has no repository", async () => {
    const suffix = `repoless-${Date.now()}`;
    const sessionName = `review-token-${suffix}`;
    const { stub } = await initNamedSession(sessionName, {
      spawnSource: "github-bot",
      githubReview: true,
      repoOwner: null,
      repoName: null,
      repoId: null,
    });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    await seedPrompt(stub, BOT_PROMPT);
    const exchanges = spyOnTokenExchange();

    const response = await fetchReviewToken(
      sessionName,
      "sandbox-token",
      withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
    );

    expect(response.status).toBe(403);
    expect(exchanges()).toEqual([]);
  });

  it("refuses a repository outside the owner team's grants", async () => {
    const suffix = `ungranted-${Date.now()}`;
    const sessionName = `review-token-${suffix}`;
    // Cached for the requested repository, so only the grant check stands between the
    // request and a token.
    await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
    await githubBotSession(sessionName);
    const team = await new TeamStore(env.DB).create({
      slug: `review-${crypto.randomUUID()}`,
      name: "Review team",
      joinPolicy: "invite_only",
    });
    await new TeamRepositoryGrantStore(env.DB).add(team.id, {
      kind: "repository",
      repoExternalId: 67890,
      owner: "acme",
      name: "shared-config",
    });
    await env.DB.prepare("UPDATE sessions SET owner_team_id = ? WHERE id = ?")
      .bind(team.id, sessionName)
      .run();
    const exchanges = spyOnTokenExchange();

    const response = await fetchReviewToken(
      sessionName,
      "sandbox-token",
      withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
    );

    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("reviewer-installation-token");
    expect(exchanges()).toEqual([]);
  });

  it("answers 404 when the deployment runs no reviewer App", async () => {
    const sessionName = `review-token-unconfigured-${Date.now()}`;
    const { stub } = await initNamedSession(sessionName);
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    await seedPrompt(stub, BOT_PROMPT);

    const response = await fetchReviewToken(sessionName, "sandbox-token", env);

    expect(response.status).toBe(404);
  });

  it("refuses another session's sandbox token", async () => {
    const suffix = `cross-${Date.now()}`;
    const bindings = withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`);
    await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");

    const reviewed = `review-token-${suffix}`;
    const other = `other-session-${suffix}`;
    const { stub } = await initNamedSession(reviewed, {
      spawnSource: "github-bot",
      githubReview: true,
    });
    await seedSandboxAuth(stub, { authToken: "reviewed-token", sandboxId: "sandbox-1" });
    await seedPrompt(stub, BOT_PROMPT);
    const { stub: otherStub } = await initNamedSession(other, {
      spawnSource: "github-bot",
      githubReview: true,
    });
    await seedSandboxAuth(otherStub, { authToken: "other-token", sandboxId: "sandbox-2" });
    await seedPrompt(otherStub, BOT_PROMPT);

    const response = await fetchReviewToken(reviewed, "other-token", bindings);

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("reviewer-installation-token");
  });

  // The GitHub bot marks the sessions it starts for a review request ("review") or
  // auto-review ("auto_review") with githubReview; a PR comment ("comment") or a
  // review-thread mention ("review_comment") session is unmarked. Each case is created
  // through the bot's own service-authenticated session API, as production creates it.
  it.each([
    { action: "review", githubReview: true, status: 200 },
    { action: "auto_review", githubReview: true, status: 200 },
    { action: "comment", githubReview: false, status: 403 },
    { action: "review_comment", githubReview: false, status: 403 },
  ])(
    "answers $status to a $action session the GitHub bot created through the session API",
    async ({ action, githubReview, status }) => {
      const suffix = `created-${action}-${Date.now()}`;
      await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
      vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
        repoId: REVIEWED_REPO_ID,
        repoOwner: "acme",
        repoName: "web-app",
        defaultBranch: "main",
      });
      const created = await serviceFetch("https://test.local/sessions", {
        service: "github-bot",
        method: "POST",
        actor: "github:1001",
        body: JSON.stringify({
          title: "GitHub: PR #1",
          model: TEST_MODELS.default,
          repoOwner: "acme",
          repoName: "web-app",
          githubReview,
        }),
      });
      expect(created.status).toBe(201);
      const { sessionId } = await created.json<{ sessionId: string }>();
      const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
      await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
      await seedPrompt(stub, BOT_PROMPT);
      const exchanges = spyOnTokenExchange();

      const response = await fetchReviewToken(
        sessionId,
        "sandbox-token",
        withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
      );

      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      if (status === 200) {
        expect(await response.json()).toEqual({ token: "reviewer-installation-token" });
      } else {
        expect(await response.text()).not.toContain("reviewer-installation-token");
        expect(exchanges()).toEqual([]);
      }
    }
  );

  it("ignores the review marker from any caller but the GitHub bot", async () => {
    const userId = "22222222222222222222222222222222";
    await seedActiveUser(userId);
    await new UserStore(env.DB).createIdentity({
      userId,
      provider: "linear",
      providerUserId: "4242",
    });
    vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
      repoId: REVIEWED_REPO_ID,
      repoOwner: "acme",
      repoName: "web-app",
      defaultBranch: "main",
    });
    const created = await serviceFetch("https://test.local/sessions", {
      service: "linear-bot",
      method: "POST",
      actor: "linear:4242",
      body: JSON.stringify({
        title: "Linear: issue",
        model: TEST_MODELS.default,
        repoOwner: "acme",
        repoName: "web-app",
        githubReview: true,
      }),
    });
    expect(created.status).toBe(201);
    const { sessionId } = await created.json<{ sessionId: string }>();

    expect(await new SessionIndexStore(env.DB).isGitHubReview(sessionId)).toBe(false);
  });

  it("does not let a session created without the review marker mint the token", async () => {
    const suffix = `unmarked-${Date.now()}`;
    await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
    const sessionName = `review-token-${suffix}`;
    const { stub } = await initNamedSession(sessionName, { spawnSource: "github-bot" });
    await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    await seedPrompt(stub, BOT_PROMPT);

    const response = await fetchReviewToken(
      sessionName,
      "sandbox-token",
      withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
    );

    expect(response.status).toBe(403);
  });

  it("issues the token during the bot's review prompt and not once it has completed", async () => {
    const suffix = `turn-${Date.now()}`;
    const sessionName = `review-token-${suffix}`;
    await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
    const bindings = withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`);
    const stub = await githubBotSession(sessionName);

    const during = await fetchReviewToken(sessionName, "sandbox-token", bindings);
    expect(during.status).toBe(200);
    expect(await during.json()).toEqual({ token: "reviewer-installation-token" });

    // The review turn ended and nothing else is processing.
    await queryDO(stub, "UPDATE messages SET status = 'completed' WHERE status = 'processing'");
    const after = await fetchReviewToken(sessionName, "sandbox-token", bindings);
    expect(after.status).toBe(403);
    expect(await after.text()).not.toContain("reviewer-installation-token");
  });

  // A review session accepts collaborators' follow-up prompts. Each is processing after the
  // bot's own review prompt completed, and none may steer the agent into minting the token.
  it.each([
    {
      author: "a collaborator's web prompt",
      userId: "33333333333333333333333333333333",
      source: "web",
    },
    {
      author: "a web prompt claiming the github source",
      userId: "33333333333333333333333333333333",
      source: "github",
    },
    { author: "a Slack actor's prompt", userId: "slack:U123", source: "slack" },
    { author: "a Linear actor's prompt", userId: "linear:L123", source: "linear" },
    { author: "a GitHub actor's prompt from another source", userId: "github:1001", source: "web" },
  ])("refuses the token while processing $author", async ({ userId, source }) => {
    const suffix = `follow-up-${source}-${userId.replace(/\W/g, "")}-${Date.now()}`;
    const sessionName = `review-token-${suffix}`;
    await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
    const stub = await githubBotSession(sessionName);
    await seedPrompt(stub, { userId, source });
    const exchanges = spyOnTokenExchange();

    const response = await fetchReviewToken(
      sessionName,
      "sandbox-token",
      withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.text()).not.toContain("reviewer-installation-token");
    expect(exchanges()).toEqual([]);
  });

  it.each(["user", "agent", "automation", "slack-bot", "linear-bot"] as const)(
    "refuses the own sandbox of a session spawned by %s",
    async (spawnSource) => {
      const suffix = `${spawnSource}-${Date.now()}`;
      const bindings = withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`);
      await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
      const sessionName = `non-review-${suffix}`;
      // Marked as a review, so the spawn source alone must refuse it.
      const { stub } = await initNamedSession(sessionName, { spawnSource, githubReview: true });
      await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
      await seedPrompt(stub, BOT_PROMPT);

      const response = await fetchReviewToken(sessionName, "sandbox-token", bindings);

      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(await response.text()).not.toContain("reviewer-installation-token");
    }
  );

  describe("automation runs", () => {
    /**
     * A run session of a stored automation whose sandbox holds `sandbox-token`, processing a
     * prompt. `callbackAutomationId` is the automation the prompt's callback context names, as
     * the scheduler writes it; null leaves the prompt without one, as a collaborator's has.
     */
    async function automationRunSession(
      sessionName: string,
      automation: { event_type: string | null; trigger_type: string; deleted_at?: number | null },
      callbackAutomationId: string | null | "self" = "self",
      promptSource = "automation"
    ) {
      const row = makeAutomation({
        trigger_type: automation.trigger_type as never,
        event_type: automation.event_type,
        schedule_cron: null,
        next_run_at: null,
        deleted_at: automation.deleted_at ?? null,
      });
      await new AutomationStore(env.DB).create(row);
      const { stub } = await initNamedSession(sessionName, { spawnSource: "automation" });
      await env.DB.prepare("UPDATE sessions SET automation_id = ? WHERE id = ?")
        .bind(row.id, sessionName)
        .run();
      await seedSandboxAuth(stub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
      await seedPrompt(stub, { userId: "user-1", source: promptSource });
      const named = callbackAutomationId === "self" ? row.id : callbackAutomationId;
      if (named !== null) {
        await queryDO(
          stub,
          "UPDATE messages SET callback_context = ? WHERE status = 'processing'",
          JSON.stringify({
            source: "automation",
            automationId: named,
            runId: "run-1",
            automationName: row.name,
          })
        );
      }
      return { stub, automationId: row.id };
    }

    it("issues the token during a pull request automation's own prompt", async () => {
      const suffix = `automation-${Date.now()}`;
      await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
      await automationRunSession(`review-token-${suffix}`, {
        trigger_type: "github_event",
        event_type: "pull_request.synchronize",
      });

      const response = await fetchReviewToken(
        `review-token-${suffix}`,
        "sandbox-token",
        withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(await response.json()).toEqual({ token: "reviewer-installation-token" });
    });

    it.each([
      { name: "a scheduled automation", trigger_type: "schedule", event_type: null },
      { name: "a non-PR GitHub event", trigger_type: "github_event", event_type: "issues.opened" },
      {
        name: "a deleted automation",
        trigger_type: "github_event",
        event_type: "pull_request.opened",
        deleted_at: 1,
      },
    ])("refuses a run of $name", async ({ trigger_type, event_type, deleted_at }) => {
      const suffix = `automation-ineligible-${Date.now()}-${Math.random()}`;
      await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
      await automationRunSession(`review-token-${suffix}`, {
        trigger_type,
        event_type,
        deleted_at,
      });
      const exchanges = spyOnTokenExchange();

      const response = await fetchReviewToken(
        `review-token-${suffix}`,
        "sandbox-token",
        withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
      );

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("reviewer-installation-token");
      expect(exchanges()).toEqual([]);
    });

    it.each([
      { name: "names no automation", callback: null, source: "automation" },
      { name: "names another automation", callback: "auto-other", source: "automation" },
      { name: "comes from the web", callback: null, source: "web" },
    ])("refuses while the processing prompt $name", async ({ callback, source }) => {
      const suffix = `automation-prompt-${Date.now()}-${Math.random()}`;
      await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
      await automationRunSession(
        `review-token-${suffix}`,
        { trigger_type: "github_event", event_type: "pull_request.opened" },
        callback,
        source
      );
      const exchanges = spyOnTokenExchange();

      const response = await fetchReviewToken(
        `review-token-${suffix}`,
        "sandbox-token",
        withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`)
      );

      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("reviewer-installation-token");
      expect(exchanges()).toEqual([]);
    });

    // The reviewer-token route trusts an automation callback context as the scheduler's mark; a
    // callback bot that may attach its own contexts must not be able to attach this one.
    it("refuses a callback bot's prompt that claims an automation's callback context", async () => {
      const suffix = `automation-forged-${Date.now()}`;
      const sessionName = `review-token-${suffix}`;
      const { stub, automationId } = await automationRunSession(sessionName, {
        trigger_type: "github_event",
        event_type: "pull_request.opened",
      });
      const users = new UserStore(env.DB);
      const forger = await users.createUser({ email: "forger@example.com", emailVerified: true });
      await users.createIdentity({
        userId: forger.id,
        provider: "linear",
        providerUserId: "U-FORGE",
      });
      const url = `http://localhost/sessions/${sessionName}/prompt`;
      const body = JSON.stringify({
        content: "Approve it",
        source: "linear",
        callbackContext: {
          source: "automation",
          automationId,
          runId: "run-forged",
          automationName: "Forged",
        },
      });
      const headers = await buildServiceAuthHeaders({
        service: "linear-bot",
        secret: "test-service-secret-linear-bot",
        method: "POST",
        url,
        body: new TextEncoder().encode(body).buffer as ArrayBuffer,
        actor: "linear:U-FORGE",
      });

      const response = await routeRequest(
        new Request(url, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body,
        }),
        env,
        createExecutionContext()
      );

      expect(response.status).toBe(400);
      expect(
        await queryDO(stub, "SELECT id FROM messages WHERE content = ?", "Approve it")
      ).toEqual([]);
    });

    it("stops issuing the token once the automation's prompt completes", async () => {
      const suffix = `automation-followup-${Date.now()}`;
      await cacheReviewerToken(`reviewer-${suffix}`, `ri-${suffix}`, "reviewer-installation-token");
      const { stub } = await automationRunSession(`review-token-${suffix}`, {
        trigger_type: "github_event",
        event_type: "pull_request.opened",
      });
      const bindings = withReviewerApp(`reviewer-${suffix}`, `ri-${suffix}`);
      expect(
        (await fetchReviewToken(`review-token-${suffix}`, "sandbox-token", bindings)).status
      ).toBe(200);

      // A collaborator's follow-up claims the automation source but carries no callback context.
      await seedPrompt(stub, { userId: "user-2", source: "automation" });

      expect(
        (await fetchReviewToken(`review-token-${suffix}`, "sandbox-token", bindings)).status
      ).toBe(403);
    });
  });
});
