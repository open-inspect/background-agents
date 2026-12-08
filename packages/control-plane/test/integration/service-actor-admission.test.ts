import { TEST_MODELS } from "@open-inspect/shared/models";
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyAdmissionRules, type AdmissionRules } from "@open-inspect/shared/admission-settings";
import { AdmissionPolicyStore } from "../../src/db/admission-policy-store";
import { IntegrationSettingsStore } from "../../src/db/integration-settings";
import { SessionIndexStore } from "../../src/db/session-index";
import { SessionPullRequestStore } from "../../src/db/session-pull-request-store";
import { TeamStore } from "../../src/db/teams";
import { UserStore } from "../../src/db/user-store";
import { GitHubSourceControlProvider } from "../../src/source-control/providers/github-provider";
import type { WorkerBindings } from "../../src/cloudflare/platform";
import { seedSearchFacts } from "../conformance/memory-search-fixtures";
import { cleanD1Tables } from "./cleanup";
import { routeRequest, seedSandboxAuthHash, serviceRequestHeaders } from "./helpers";
import { seedPrompt } from "./memory-test-helpers";
import { seedEnvironment, seedTeam } from "./ownership-test-helpers";

async function actorRequest(
  provider: "slack" | "linear" | "github",
  profile: Record<string, unknown>,
  overrides: Partial<WorkerBindings> = {},
  path = "/actors/me",
  actorId = "new-actor"
): Promise<Response> {
  const url = `https://test.local${path}`;
  const body = JSON.stringify(profile);
  return routeRequest(
    new Request(url, {
      method: "POST",
      headers: await serviceRequestHeaders(url, {
        service: `${provider}-bot`,
        method: "POST",
        actor: `${provider}:${actorId}`,
        body,
      }),
      body,
    }),
    {
      ...env,
      ALLOWED_USERS: "",
      ALLOWED_EMAILS: "",
      ALLOWED_EMAIL_DOMAINS: "corp.test",
      ALLOWED_GITHUB_ORGS: "",
      UNSAFE_ALLOW_ALL_USERS: "false",
      BROWSER_AUTH_SECRET: undefined,
      GITHUB_CLIENT_ID: undefined,
      GITHUB_CLIENT_SECRET: undefined,
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      ...overrides,
    },
    createExecutionContext()
  );
}

async function expectNoEnrollment(): Promise<void> {
  for (const table of ["users", "user_identities", "user_role_assignments", "sessions"]) {
    expect(await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first()).toEqual({
      count: 0,
    });
  }
}

async function setManagedRules(rules: Partial<AdmissionRules>): Promise<void> {
  await env.DB.prepare(
    "UPDATE workspace_admission_policy SET rules_json = ?, revision = revision + 1 WHERE id = 1"
  )
    .bind(JSON.stringify({ ...emptyAdmissionRules(), ...rules }))
    .run();
}

beforeEach(async () => {
  await cleanD1Tables();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO workspace_admission_policy (id, schema_version, revision, rules_json) VALUES (1, 1, 0, ?)"
  )
    .bind(JSON.stringify(emptyAdmissionRules()))
    .run();
});

afterEach(() => vi.restoreAllMocks());

describe.each(["slack", "linear"] as const)("%s actor admission", (provider) => {
  it.each([
    ["exact email", { ALLOWED_EMAIL_DOMAINS: "", ALLOWED_EMAILS: " OTHER@test, ADA@CORP.TEST " }],
    ["email domain", { ALLOWED_EMAIL_DOMAINS: " CORP.TEST " }],
    ["explicit open access", { ALLOWED_EMAIL_DOMAINS: "", UNSAFE_ALLOW_ALL_USERS: " TRUE " }],
  ])("enrolls a new Member through %s", async (_name, settings) => {
    const response = await actorRequest(provider, { email: " Ada@Corp.Test " }, settings);
    expect(response.status).toBe(204);
    const users = new UserStore(env.DB);
    const user = await users.getUserByEmail("ada@corp.test");
    expect(user).toMatchObject({ emailVerified: true });
    expect(await users.getIdentity(provider, "new-actor")).toMatchObject({ userId: user!.id });
    expect(
      await env.DB.prepare("SELECT role_id FROM user_role_assignments WHERE user_id = ?")
        .bind(user!.id)
        .first()
    ).toEqual({ role_id: "role_builtin_member" });
  });

  it.each([
    { name: "email", rules: { allowedEmails: ["ada@managed.test"] } },
    { name: "domain", rules: { allowedEmailDomains: ["managed.test"] } },
  ])(
    "reads a new managed $name grant without OAuth configuration or a restart",
    async ({ rules }) => {
      const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");
      const denied = await actorRequest(provider, { email: "ada@managed.test" });
      expect(denied.status).toBe(403);
      await expectNoEnrollment();

      await setManagedRules(rules);
      const admitted = await actorRequest(provider, { email: " Ada@Managed.Test " });
      expect(admitted.status).toBe(204);
      const users = new UserStore(env.DB);
      const user = await users.getUserByEmail("ada@managed.test");
      expect(user).toMatchObject({ emailVerified: true });
      expect(await users.getIdentity(provider, "new-actor")).toMatchObject({ userId: user!.id });
      expect(policyRead).toHaveBeenCalledTimes(2);
    }
  );

  it("applies managed-rule removal to new actors while retaining already enrolled actors", async () => {
    await setManagedRules({ allowedEmailDomains: ["managed.test"] });
    expect((await actorRequest(provider, { email: "ada@managed.test" })).status).toBe(204);
    await setManagedRules({});

    const denied = await actorRequest(
      provider,
      { email: "other@managed.test" },
      {},
      "/actors/me",
      "later-actor"
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "actor_admission_denied" });
    const users = new UserStore(env.DB);
    expect(await users.getIdentity(provider, "later-actor")).toBeNull();
    expect(await users.getUserByEmail("other@managed.test")).toBeNull();
    const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");
    expect((await actorRequest(provider, {})).status).toBe(204);
    expect(policyRead).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first()).toEqual({
      count: 1,
    });
  });

  it.each([
    { allowedEmails: ["other@managed.test"] },
    { allowedEmailDomains: ["managed.test"] },
    { allowedGitHubUsers: ["new-actor"] },
    { allowedGitHubOrganizations: ["corp"] },
  ])("never treats unsafe mode as open when managed rules are nonempty: %j", async (rules) => {
    await setManagedRules(rules);
    const response = await actorRequest(
      provider,
      { email: "ada@corp.test" },
      {
        ALLOWED_EMAIL_DOMAINS: "",
        UNSAFE_ALLOW_ALL_USERS: "true",
      }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "actor_admission_denied" });
    await expectNoEnrollment();
  });

  it.each(["missing", "corrupt"] as const)(
    "fails closed on %s managed policy even with a deployment grant",
    async (failure) => {
      const sensitiveValue = "private-policy-data";
      if (failure === "missing") {
        await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
      } else {
        await env.DB.prepare("UPDATE workspace_admission_policy SET rules_json = ? WHERE id = 1")
          .bind(sensitiveValue)
          .run();
      }
      const response = await actorRequest(provider, { email: "ada@corp.test" });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: "Authorization unavailable",
        code: "authorization_unavailable",
      });
      await expectNoEnrollment();
      const audit = await env.DB.prepare(
        "SELECT metadata_json FROM authorization_audit_events"
      ).all();
      expect(JSON.stringify(audit.results)).not.toContain(sensitiveValue);
    }
  );

  it("does not fall back to unsafe allow-all when the policy row is missing", async () => {
    await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
    const response = await actorRequest(
      provider,
      { email: "ada@corp.test" },
      {
        ALLOWED_EMAIL_DOMAINS: "",
        UNSAFE_ALLOW_ALL_USERS: "true",
      }
    );
    expect(response.status).toBe(503);
    await expectNoEnrollment();
  });

  it.each([
    ["an unrelated domain", "ada@elsewhere.test", {}],
    ["a subdomain", "ada@sub.corp.test", {}],
    ["a suffix lookalike", "ada@evilcorp.test", {}],
    [
      "an unmatched exact email",
      "other@corp.test",
      { ALLOWED_EMAIL_DOMAINS: "", ALLOWED_EMAILS: "ada@corp.test" },
    ],
    ["no admission settings", "ada@corp.test", { ALLOWED_EMAIL_DOMAINS: "" }],
    [
      "GitHub username only",
      "ada@corp.test",
      { ALLOWED_EMAIL_DOMAINS: "", ALLOWED_USERS: "new-actor" },
    ],
    [
      "GitHub organization only",
      "ada@corp.test",
      { ALLOWED_EMAIL_DOMAINS: "", ALLOWED_GITHUB_ORGS: "corp" },
    ],
    [
      "unsafe allow-all alongside an allowlist",
      "ada@elsewhere.test",
      { UNSAFE_ALLOW_ALL_USERS: "true" },
    ],
  ])(
    "refuses %s before writing a user, identity, role, or session",
    async (_name, email, settings) => {
      const response = await actorRequest(provider, { email }, settings);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "actor_admission_denied" });
      await expectNoEnrollment();
    }
  );

  it("enforces admission on session creation as well as explicit enrollment", async () => {
    const response = await actorRequest(
      provider,
      {
        title: "Unadmitted launch",
        model: TEST_MODELS.default,
        actorEmail: "ada@elsewhere.test",
      },
      {},
      "/sessions"
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "actor_admission_denied" });
    await expectNoEnrollment();
  });

  it("requires an attested email even with open access", async () => {
    const response = await actorRequest(
      provider,
      {},
      {
        ALLOWED_EMAIL_DOMAINS: "",
        UNSAFE_ALLOW_ALL_USERS: "true",
      }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "actor_email_required" });
    await expectNoEnrollment();
  });

  it.each(["viewer", "suspended"])(
    "links an existing %s without changing its restrictions",
    async (restriction) => {
      const users = new UserStore(env.DB);
      const user = await users.createUser({ email: "ada@elsewhere.test", emailVerified: true });
      if (restriction === "viewer") {
        await env.DB.prepare(
          "UPDATE user_role_assignments SET role_id = 'role_builtin_viewer' WHERE user_id = ?"
        )
          .bind(user.id)
          .run();
      } else {
        await env.DB.prepare("UPDATE users SET suspended_at = 1 WHERE id = ?").bind(user.id).run();
      }
      await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
      const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");

      const response = await actorRequest(
        provider,
        {
          title: "Restricted launch",
          model: TEST_MODELS.default,
          actorEmail: "ada@elsewhere.test",
        },
        {},
        "/sessions"
      );
      expect(response.status).toBe(403);
      expect(policyRead).not.toHaveBeenCalled();
      expect(await users.getIdentity(provider, "new-actor")).toMatchObject({ userId: user.id });
      expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first()).toEqual({
        count: 1,
      });
      expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM sessions").first()).toEqual({
        count: 0,
      });
      expect(
        await env.DB.prepare("SELECT role_id FROM user_role_assignments WHERE user_id = ?")
          .bind(user.id)
          .first()
      ).toEqual({
        role_id: restriction === "viewer" ? "role_builtin_viewer" : "role_builtin_member",
      });
    }
  );

  it("does not create a second Member for a restricted user's different, unadmitted email", async () => {
    const users = new UserStore(env.DB);
    const user = await users.createUser({ email: "web@corp.test" });
    await env.DB.prepare("UPDATE users SET suspended_at = 1 WHERE id = ?").bind(user.id).run();

    const response = await actorRequest(provider, { email: "slack@elsewhere.test" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "actor_admission_denied" });
    expect(await users.getIdentity(provider, "new-actor")).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first()).toEqual({
      count: 1,
    });
  });

  it("links a previously admitted user without reading an unavailable policy", async () => {
    const users = new UserStore(env.DB);
    const user = await users.createUser({ email: "ada@elsewhere.test", emailVerified: true });
    await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
    const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");
    expect((await actorRequest(provider, { email: "ada@elsewhere.test" })).status).toBe(204);
    expect(await users.getIdentity(provider, "new-actor")).toMatchObject({ userId: user.id });
    expect(policyRead).not.toHaveBeenCalled();
  });

  it("admits known actors without reapplying admission or requiring an email", async () => {
    await new UserStore(env.DB).resolveOrCreateUser(
      {
        provider,
        providerUserId: "new-actor",
        providerEmail: "ada@elsewhere.test",
      },
      () => {}
    );
    await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
    const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");
    expect((await actorRequest(provider, {})).status).toBe(204);
    expect(policyRead).not.toHaveBeenCalled();
  });
});

describe("GitHub actor admission", () => {
  const reviewPath = "/internal/github-bot/reviews";
  const review = {
    pullNumber: 42,
    autoReview: false,
    repoOwner: "acme",
    repoName: "widgets",
    scmLogin: "devin[bot]",
    model: TEST_MODELS.default,
  };

  it("creates a dedicated review without enrolling its explicitly allowed GitHub App", async () => {
    await new IntegrationSettingsStore(env.DB).setGlobal("github", {
      defaults: { additionalTriggerUsers: ["Devin[bot]"] },
    });
    vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
      repoId: 12345,
      repoOwner: "acme",
      repoName: "widgets",
      defaultBranch: "main",
    });
    const normal = await actorRequest("github", review, {}, "/sessions", "158243242");
    expect(await normal.json()).toMatchObject({ code: "actor_admission_denied" });
    const response = await actorRequest("github", review, {}, reviewPath, "158243242");
    expect(response.status, await response.clone().text()).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    const sessions = new SessionIndexStore(env.DB);
    expect(await sessions.get(sessionId)).toMatchObject({
      spawnSource: "github-bot",
      repoOwner: "acme",
      repoName: "widgets",
      userId: null,
    });
    expect(await sessions.isGitHubReview(sessionId)).toBe(true);
    const promptPath = `${reviewPath}/${sessionId}/prompt`;
    const prompt = { source: "github", content: "Review acme/widgets pull request #42" };
    const otherActor = await actorRequest("github", prompt, {}, promptPath, "158243243");
    expect(otherActor.status).toBe(404);
    const delivered = await actorRequest("github", prompt, {}, promptPath, "158243242");
    expect(delivered.status, await delivered.clone().text()).toBe(200);
    expect(await delivered.json()).toMatchObject({ messageId: expect.any(String) });
    expect(await new UserStore(env.DB).getIdentity("github", "158243242")).toBeNull();
    const enrollment = await actorRequest("github", {}, {}, "/actors/me", "158243242");
    expect(await enrollment.json()).toMatchObject({ code: "actor_admission_denied" });
  });

  it.each([false, true])("boots reviews with no memory access (child=%s)", async (spawn) => {
    await new IntegrationSettingsStore(env.DB).setGlobal("github", {
      defaults: { additionalTriggerUsers: ["devin[bot]"] },
    });
    const repoId = 12345;
    vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
      repoId,
      repoOwner: review.repoOwner,
      repoName: review.repoName,
      defaultBranch: "main",
    });
    await seedTeam("memory-team", []);
    await seedEnvironment("team-env", "memory-team");
    await seedSearchFacts(env.DB, "memory-owner", [
      { id: "personal-fact" },
      { id: "team-env-fact", partition: { type: "environment", environmentId: "team-env" } },
      { id: "review-repo-fact", partition: { type: "repository", repoId } },
      { id: "other-repo-fact", partition: { type: "repository", repoId: repoId + 1 } },
    ]);
    const response = await actorRequest("github", review, {}, reviewPath, "158243242");
    expect(response.status, await response.clone().text()).toBe(201);
    let { sessionId } = await response.json<{ sessionId: string }>();
    const stub = env.SESSION.get(env.SESSION.idFromName(sessionId));
    await seedSandboxAuthHash(stub, { authToken: "review-token", sandboxId: "review-sandbox" });
    if (spawn) {
      const parentSessionId = sessionId;
      await seedPrompt(stub, null);
      const child = await SELF.fetch(`https://test.local/sessions/${parentSessionId}/children`, {
        method: "POST",
        headers: { Authorization: "Bearer review-token", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Child review", prompt: "Check the tests" }),
      });
      expect(child.status, await child.clone().text()).toBe(201);
      ({ sessionId } = await child.json<{ sessionId: string }>());
      expect(await new SessionIndexStore(env.DB).get(sessionId)).toMatchObject({
        parentSessionId,
        spawnSource: "agent",
        userId: null,
        ownerTeamId: null,
      });
      await seedSandboxAuthHash(env.SESSION.get(env.SESSION.idFromName(sessionId)), {
        authToken: "review-token",
        sandboxId: "review-child-sandbox",
      });
    }
    const sandbox = (path = "", body?: object) =>
      SELF.fetch(`https://test.local/sessions/${sessionId}/sandbox-memory${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: "Bearer review-token", "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const boot = await sandbox();
    expect(boot.status).toBe(200);
    await expect(boot.json()).resolves.toMatchObject({
      schemaVersion: 1,
      manifestSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      rendered: "",
    });

    for (const id of ["personal-fact", "team-env-fact", "review-repo-fact", "other-repo-fact"]) {
      expect((await sandbox(`/${id}`)).status).toBe(404);
    }
    const fact = {
      memoryType: "fact",
      title: "Review memory",
      description: "Attempted sandbox memory",
      content: "Do not save",
    };
    for (const scopeType of ["personal", "environment", "repository"]) {
      expect((await sandbox("", { ...fact, scopeType })).status).toBe(403);
      expect((await sandbox("/search", { query: "knowledge", scopeType })).status).toBe(403);
    }
    expect((await sandbox("/search", { query: "knowledge" })).status).toBe(403);
  });

  it.each([
    ["unlisted App", {}, 403],
    ["human", { scmLogin: "devin" }, 400],
    ["other repository", { repoName: "unlisted" }, 403],
    ["environment", { environmentId: "private" }, 400],
    ["team", { teamId: "private" }, 400],
    ["ordinary session", { pullNumber: undefined }, 400],
  ] as const)("rejects a bot review request for %s", async (name, body, status) => {
    await new IntegrationSettingsStore(env.DB).setGlobal("github", {
      enabledRepos: ["acme/widgets"],
      defaults: {
        allowedTriggerUsers: name === "unlisted App" ? [] : ["devin[bot]"],
        additionalTriggerUsers: ["devin[bot]"],
      },
    });
    const response = await actorRequest(
      "github",
      { ...review, ...body },
      {},
      reviewPath,
      "158243242"
    );
    expect(response.status).toBe(status);
    await expectNoEnrollment();
  });

  it.each([
    { autoReview: false, legacy: false },
    { autoReview: true, legacy: false },
    { autoReview: true, legacy: true },
    { autoReview: true, legacy: true, workspaceLink: true },
  ])(
    "rejects an unenrolled bot review of a team-linked PR (autoReview: $autoReview, legacy: $legacy, workspaceLink: $workspaceLink)",
    async ({ autoReview, legacy, workspaceLink = false }) => {
      await new IntegrationSettingsStore(env.DB).setGlobal("github", {
        defaults: { additionalTriggerUsers: ["devin[bot]"], autoReviewOnOpen: true },
      });
      const repoId = 12345;
      const repository = { repoId, repoOwner: review.repoOwner, repoName: review.repoName };
      vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
        ...repository,
        defaultBranch: "main",
      });
      const team = await new TeamStore(env.DB).create({
        name: "Review team",
        slug: "review-team",
        joinPolicy: "invite_only",
      });
      const sessionId = "team-linked-session";
      await new SessionIndexStore(env.DB).create({
        id: sessionId,
        title: null,
        ...repository,
        model: TEST_MODELS.default,
        reasoningEffort: null,
        baseBranch: "main",
        status: "completed",
        ownerTeamId: team.id,
        visibility: "team",
        createdAt: 1,
        updatedAt: 1,
      });
      await new SessionPullRequestStore(env.DB).upsert({
        artifactId: "team-linked-pr",
        sessionId,
        repositoryExternalId: legacy ? null : String(repoId),
        repoOwner: legacy ? review.repoOwner.toUpperCase() : review.repoOwner,
        repoName: legacy ? review.repoName.toUpperCase() : review.repoName,
        prNumber: review.pullNumber,
        url: "https://github.com/acme/widgets/pull/42",
        lifecycleState: "open",
        isDraft: false,
        headBranch: "feature",
        baseBranch: "main",
        headSha: null,
        providerCreatedAt: null,
        providerUpdatedAt: null,
        mergedAt: null,
        closedAt: null,
        createdAt: 1,
        updatedAt: 1,
      });
      if (workspaceLink) {
        // A canonical workspace link for the same PR must not hide the legacy team link.
        await new SessionIndexStore(env.DB).create({
          id: "workspace-linked-session",
          title: null,
          ...repository,
          model: TEST_MODELS.default,
          reasoningEffort: null,
          baseBranch: "main",
          status: "completed",
          ownerTeamId: null,
          visibility: "workspace",
          createdAt: 1,
          updatedAt: 1,
        });
        await new SessionPullRequestStore(env.DB).upsert({
          artifactId: "workspace-linked-pr",
          sessionId: "workspace-linked-session",
          repositoryExternalId: String(repoId),
          repoOwner: review.repoOwner,
          repoName: review.repoName,
          prNumber: review.pullNumber,
          url: "https://github.com/acme/widgets/pull/42",
          lifecycleState: "open",
          isDraft: false,
          headBranch: "feature",
          baseBranch: "main",
          headSha: null,
          providerCreatedAt: null,
          providerUpdatedAt: null,
          mergedAt: null,
          closedAt: null,
          createdAt: 1,
          updatedAt: 1,
        });
      }
      const response = await actorRequest(
        "github",
        { ...review, autoReview },
        {},
        reviewPath,
        "158243242"
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ code: "not_member" });
    }
  );

  it("does not treat a GitHub bot profile email as proof of admission", async () => {
    const response = await actorRequest("github", { email: "ada@corp.test" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "actor_admission_denied" });
    await expectNoEnrollment();
  });

  it("does not turn managed GitHub rules or unverified profile emails into bot evidence", async () => {
    await setManagedRules({
      allowedEmails: ["ada@managed.test"],
      allowedEmailDomains: ["managed.test"],
      allowedGitHubUsers: ["new-actor"],
      allowedGitHubOrganizations: ["corp"],
    });
    const response = await actorRequest(
      "github",
      { email: "ada@managed.test" },
      {
        ALLOWED_EMAIL_DOMAINS: "",
        UNSAFE_ALLOW_ALL_USERS: "true",
      }
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "actor_admission_denied" });
    await expectNoEnrollment();
  });

  it("admits a known GitHub actor without requiring new admission evidence", async () => {
    await new UserStore(env.DB).resolveOrCreateUser(
      {
        provider: "github",
        providerUserId: "new-actor",
      },
      () => {}
    );
    await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
    const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");
    expect((await actorRequest("github", {})).status).toBe(204);
    expect(policyRead).not.toHaveBeenCalled();
  });
});
