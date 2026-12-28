import { createExecutionContext, env } from "cloudflare:test";
import { BROWSER_AUTH_CLIENT_IP_HEADER } from "@open-inspect/shared/browser-auth-routes";
import { BUILT_IN_ROLE_REGISTRY } from "@open-inspect/shared/rbac";
import { buildServiceAuthHeaders } from "@open-inspect/shared/service-auth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanD1Tables } from "./cleanup";
import { getSetCookies, routeRequest, serviceFetchWithBindings } from "./helpers";

const CONTROL_PLANE_ORIGIN = "https://control-plane.test.local";
const PUBLIC_WEB_ORIGIN = "https://app.test.local";
const GITHUB_USER_ID = "583231";
const ROUTE = "https://test.local/internal/github-organization-member-removed";

type Bindings = Parameters<typeof routeRequest>[1];

const ORG_ONLY_POLICY: Bindings = {
  ...env,
  // Google sign-in would need an email rule; this suite signs in with GitHub alone.
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
  UNSAFE_ALLOW_ALL_USERS: "false",
  ALLOWED_GITHUB_ORGS: "acme",
};
const ORG_OR_USER_POLICY: Bindings = { ...ORG_ONLY_POLICY, ALLOWED_USERS: "octocat" };

// Better Auth rate-limits per client IP and keeps counts across tests.
let signInCount = 0;
let membershipStatus: "active" | "removed" | "error" = "active";

beforeAll(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({
        access_token: "github-access-token",
        token_type: "bearer",
        expires_in: 28_800,
        refresh_token: "github-refresh-token",
        refresh_token_expires_in: 15_897_600,
      });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({ id: Number(GITHUB_USER_ID), login: "octocat", name: "The Octocat" });
    }
    if (url.startsWith("https://api.github.com/user/emails")) {
      return Response.json([
        { email: "octocat@example.com", primary: true, verified: true, visibility: "private" },
      ]);
    }
    if (url === "https://api.github.com/user/memberships/orgs/acme") {
      if (membershipStatus === "active") return Response.json({ state: "active", role: "member" });
      if (membershipStatus === "removed")
        return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ message: "Server Error" }, { status: 500 });
    }
    throw new Error(`Unexpected external request: ${url}`);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await cleanD1Tables();
  // A test may delete or rewrite the singleton policy row; start each one from the seeded state.
  await env.DB.prepare(
    `INSERT OR REPLACE INTO workspace_admission_policy
       (id, schema_version, revision, rules_json)
     VALUES (1, 1, 0, ?)`
  )
    .bind(
      JSON.stringify({
        allowedGitHubUsers: [],
        allowedEmails: [],
        allowedEmailDomains: [],
        allowedGitHubOrganizations: [],
      })
    )
    .run();
  membershipStatus = "active";
});

async function signedWebRequest(
  bindings: Bindings,
  clientIp: string,
  path: string,
  init: { method: "GET" | "POST"; body?: string; cookie?: string }
): Promise<Request> {
  const url = `${CONTROL_PLANE_ORIGIN}${path}`;
  return new Request(url, {
    method: init.method,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.cookie ? { Cookie: init.cookie } : {}),
      [BROWSER_AUTH_CLIENT_IP_HEADER]: clientIp,
      Origin: PUBLIC_WEB_ORIGIN,
      ...(await buildServiceAuthHeaders({
        service: "web",
        secret: String(bindings.SERVICE_AUTH_SECRET_WEB),
        method: init.method,
        url,
        body: init.body,
      })),
    },
    body: init.body,
  });
}

function cookiePair(response: Response, name: string): string {
  const cookie = getSetCookies(response.headers).find((value) => value.startsWith(`${name}=`));
  if (!cookie) throw new Error(`Missing ${name} cookie`);
  return cookie.split(";", 1)[0];
}

/** Sign octocat in through GitHub, which the bindings' policy must admit; returns the user ID. */
async function signInAsOctocat(bindings: Bindings): Promise<string> {
  const clientIp = `203.0.113.${++signInCount}`;
  const initiation = await routeRequest(
    await signedWebRequest(bindings, clientIp, "/api/auth/sign-in/social", {
      method: "POST",
      body: JSON.stringify({ provider: "github", callbackURL: "/", disableRedirect: true }),
    }),
    bindings,
    createExecutionContext()
  );
  expect(initiation.status, await initiation.clone().text()).toBe(200);
  const state = new URL((await initiation.json<{ url: string }>()).url).searchParams.get("state");
  const callback = await routeRequest(
    await signedWebRequest(
      bindings,
      clientIp,
      `/api/auth/callback/github?code=code&state=${encodeURIComponent(state ?? "")}`,
      { method: "GET", cookie: cookiePair(initiation, "__Secure-openinspect.state") }
    ),
    bindings,
    createExecutionContext()
  );
  expect(callback.status).toBe(302);
  expect(callback.headers.get("Location")).toBe("/");
  const user = await env.DB.prepare(
    `SELECT user_id FROM user_identities WHERE provider = 'github' AND provider_user_id = ?`
  )
    .bind(GITHUB_USER_ID)
    .first<{ user_id: string }>();
  return user!.user_id;
}

function reportRemoval(
  bindings: Bindings,
  body: unknown = {
    organization: "Acme",
    user: { id: GITHUB_USER_ID, login: "octocat" },
  },
  service: "github-bot" | "slack-bot" = "github-bot"
): Promise<Response> {
  return serviceFetchWithBindings(bindings, ROUTE, {
    method: "POST",
    service,
    body: JSON.stringify(body),
  });
}

async function memberState(userId: string) {
  return {
    user: await env.DB.prepare("SELECT suspended_at FROM users WHERE id = ?")
      .bind(userId)
      .first<{ suspended_at: number | null }>(),
    sessions: (
      await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_sessions WHERE userId = ?")
        .bind(userId)
        .first<{ count: number }>()
    )?.count,
  };
}

async function statusAudits(userId: string) {
  const rows = await env.DB.prepare(
    `SELECT principal_kind, actor_user_id_snapshot, actor_service_snapshot, reason_code,
            operation_result, metadata_json
     FROM authorization_audit_events
     WHERE action = 'workspace.member_status_updated' AND target_user_id_snapshot = ?`
  )
    .bind(userId)
    .all<{ metadata_json: string }>();
  return rows.results.map((row) => ({ ...row, metadata_json: JSON.parse(row.metadata_json) }));
}

describe("POST /internal/github-organization-member-removed", () => {
  it("suspends an organization-admitted member removed from the organization", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    expect((await memberState(userId)).sessions).toBe(1);
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "suspended", userId });
    const state = await memberState(userId);
    expect(state.user?.suspended_at).toEqual(expect.any(Number));
    expect(state.sessions).toBe(0);
    expect(await statusAudits(userId)).toEqual([
      {
        principal_kind: "service",
        actor_user_id_snapshot: null,
        actor_service_snapshot: "github-bot",
        reason_code: "admission_revoked",
        operation_result: "applied",
        metadata_json: {
          before: { suspended: false, suspendedAt: null },
          requested: {
            suspended: true,
            trigger: "github_organization_member_removed",
            organization: "acme",
            githubUserId: GITHUB_USER_ID,
          },
          after: { suspended: true, suspendedAt: state.user!.suspended_at },
        },
      },
    ]);
  });

  it("keeps a member another rule still admits", async () => {
    const userId = await signInAsOctocat(ORG_OR_USER_POLICY);
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_OR_USER_POLICY);

    await expect(response.json()).resolves.toEqual({ status: "ignored", reason: "still_admitted" });
    expect((await memberState(userId)).user?.suspended_at).toBeNull();
    expect(await statusAudits(userId)).toEqual([]);
  });

  it("keeps a member still in the organization", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);

    const response = await reportRemoval(ORG_ONLY_POLICY);

    await expect(response.json()).resolves.toEqual({ status: "ignored", reason: "still_admitted" });
    expect((await memberState(userId)).user?.suspended_at).toBeNull();
  });

  it("matches the removed person by GitHub user ID, not login", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY, {
      organization: "acme",
      user: { id: "999", login: "octocat" },
    });

    await expect(response.json()).resolves.toEqual({
      status: "ignored",
      reason: "no_matching_user",
    });
    expect((await memberState(userId)).user?.suspended_at).toBeNull();
  });

  it("ignores an organization the admission policy has no rule for", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY, {
      organization: "elsewhere",
      user: { id: GITHUB_USER_ID, login: "octocat" },
    });

    await expect(response.json()).resolves.toEqual({
      status: "ignored",
      reason: "organization_not_in_policy",
    });
    expect((await memberState(userId)).user?.suspended_at).toBeNull();
  });

  it("acts on an organization rule saved in the settings policy", async () => {
    const settingsPolicy: Bindings = {
      ...ORG_ONLY_POLICY,
      ALLOWED_GITHUB_ORGS: "",
      ALLOWED_EMAILS: "recovery@example.com",
    };
    await env.DB.prepare(
      "UPDATE workspace_admission_policy SET rules_json = ?, revision = revision + 1 WHERE id = 1"
    )
      .bind(
        JSON.stringify({
          allowedGitHubUsers: [],
          allowedEmails: [],
          allowedEmailDomains: [],
          allowedGitHubOrganizations: ["acme"],
        })
      )
      .run();
    const userId = await signInAsOctocat(settingsPolicy);
    membershipStatus = "removed";

    const response = await reportRemoval(settingsPolicy);

    await expect(response.json()).resolves.toEqual({ status: "suspended", userId });
  });

  it("does not suspend the last active Owner", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    await env.DB.prepare("UPDATE user_role_assignments SET role_id = ? WHERE user_id = ?")
      .bind(BUILT_IN_ROLE_REGISTRY.owner.id, userId)
      .run();
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "suspension_refused",
      reason: "last_active_owner",
      userId,
    });
    const state = await memberState(userId);
    expect(state.user?.suspended_at).toBeNull();
    expect(state.sessions).toBe(1);
    expect(await statusAudits(userId)).toMatchObject([
      { principal_kind: "service", reason_code: "owner_conflict", operation_result: "rejected" },
    ]);
  });

  it("suspends an Owner while another active Owner remains", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    await env.DB.prepare("UPDATE user_role_assignments SET role_id = ? WHERE user_id = ?")
      .bind(BUILT_IN_ROLE_REGISTRY.owner.id, userId)
      .run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users (id, created_at, updated_at) VALUES (?, 1, 1)").bind(
        "f".repeat(32)
      ),
      env.DB.prepare("UPDATE user_role_assignments SET role_id = ? WHERE user_id = ?").bind(
        BUILT_IN_ROLE_REGISTRY.owner.id,
        "f".repeat(32)
      ),
    ]);
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY);

    await expect(response.json()).resolves.toEqual({ status: "suspended", userId });
  });

  it("is a no-op for a member who is already suspended", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    await env.DB.prepare("UPDATE users SET suspended_at = 7 WHERE id = ?").bind(userId).run();
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY);

    await expect(response.json()).resolves.toEqual({
      status: "ignored",
      reason: "no_active_membership",
    });
    expect((await memberState(userId)).user?.suspended_at).toBe(7);
    expect(await statusAudits(userId)).toEqual([]);
  });

  it("suspends nobody and asks for a retry when GitHub cannot answer", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    membershipStatus = "error";

    const response = await reportRemoval(ORG_ONLY_POLICY);

    expect(response.status).toBe(503);
    expect((await memberState(userId)).user?.suspended_at).toBeNull();
  });

  it("suspends nobody when the admission policy is unreadable", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    await env.DB.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY);

    expect(response.status).toBe(503);
    expect((await memberState(userId)).user?.suspended_at).toBeNull();
  });

  it("accepts an Enterprise Managed User login, which contains an underscore", async () => {
    const userId = await signInAsOctocat(ORG_ONLY_POLICY);
    membershipStatus = "removed";

    const response = await reportRemoval(ORG_ONLY_POLICY, {
      organization: "acme",
      user: { id: GITHUB_USER_ID, login: "mona-cat_octo" },
    });

    await expect(response.json()).resolves.toEqual({ status: "suspended", userId });
  });

  it("rejects a malformed body and any service but the GitHub bot", async () => {
    expect(
      (
        await reportRemoval(ORG_ONLY_POLICY, {
          organization: "acme",
          user: { id: "not-a-number", login: "octocat" },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await reportRemoval(
          ORG_ONLY_POLICY,
          { organization: "acme", user: { id: GITHUB_USER_ID, login: "octocat" } },
          "slack-bot"
        )
      ).status
    ).toBe(403);
  });
});
