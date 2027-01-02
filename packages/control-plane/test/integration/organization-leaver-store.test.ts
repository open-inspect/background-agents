import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORGANIZATION_SWEEP_REASON_CODE,
  ORGANIZATION_SWEEP_SERVICE,
  OrganizationMembershipSweep,
} from "../../src/auth/user/organization-membership-sweep";
import { AuthorizationStore } from "../../src/db/authorization-store";
import { OrganizationLeaverStore } from "../../src/db/organization-leaver-store";
import { UserStore } from "../../src/db/user-store";
import { createLogger } from "../../src/logger";
import { cleanD1Tables } from "./cleanup";
import { sqlDatabase } from "./helpers";
import { insertAuthSession, insertCanonicalUser, insertIdentity } from "./identity-seed-helpers";

async function seedMember(id: string, githubId: string, role = "role_builtin_member") {
  await insertCanonicalUser({ id, email: `${id}@example.com`, emailVerified: 1 });
  await insertIdentity({
    id: `identity-${id}`,
    userId: id,
    provider: "github",
    providerUserId: githubId,
    accessToken: "stored-credential",
  });
  await env.DB.prepare(
    "INSERT INTO user_role_assignments (user_id, role_id) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET role_id = excluded.role_id"
  )
    .bind(id, role)
    .run();
  await insertAuthSession({ id: `session-${id}`, userId: id });
}

beforeEach(cleanD1Tables);
afterEach(cleanD1Tables);

describe("OrganizationLeaverStore (D1)", () => {
  it("lists unsuspended GitHub members with their owner flag", async () => {
    await seedMember("alice", "101", "role_builtin_owner");
    await seedMember("bob", "102");
    await insertCanonicalUser({ id: "no-github", email: null });

    const candidates = await new OrganizationLeaverStore(sqlDatabase(env.DB)).listCandidates();

    expect(candidates).toEqual([
      expect.objectContaining({ userId: "alice", githubUserId: "101", isOwner: true }),
      expect.objectContaining({
        userId: "bob",
        githubUserId: "102",
        isOwner: false,
        verifiedEmail: "bob@example.com",
      }),
    ]);
  });

  it("leaves out someone known only through the GitHub bot", async () => {
    await seedMember("bob", "102");
    const db = sqlDatabase(env.DB);
    await new UserStore(db).resolveOrCreateUser(
      { provider: "github", providerUserId: "900", providerLogin: "outside-contributor" },
      () => {}
    );

    const candidates = await new OrganizationLeaverStore(db).listCandidates();

    expect(candidates.map((candidate) => candidate.userId)).toEqual(["bob"]);
  });

  it("lists every GitHub identity of a member who has signed in with one of them", async () => {
    await seedMember("bob", "102");
    await insertIdentity({
      id: "identity-bob-2",
      userId: "bob",
      provider: "github",
      providerUserId: "103",
    });

    const candidates = await new OrganizationLeaverStore(sqlDatabase(env.DB)).listCandidates();

    expect(candidates.map((candidate) => candidate.githubUserId).sort()).toEqual(["102", "103"]);
  });

  it("leaves out a suspended member", async () => {
    await seedMember("bob", "102");
    await env.DB.prepare("UPDATE users SET suspended_at = 1 WHERE id = 'bob'").run();

    expect(await new OrganizationLeaverStore(sqlDatabase(env.DB)).listCandidates()).toEqual([]);
  });
});

describe("OrganizationMembershipSweep (D1)", () => {
  it("suspends a leaver, ends their sessions and records a service audit row", async () => {
    for (const [id, githubId] of [
      ["ann", "101"],
      ["bob", "102"],
      ["cat", "103"],
    ]) {
      await seedMember(id!, githubId!);
    }
    const db = sqlDatabase(env.DB);

    const result = await new OrganizationMembershipSweep(
      async () => ({
        rules: {
          allowedGitHubUsers: [],
          allowedEmails: [],
          allowedEmailDomains: [],
          allowedGitHubOrganizations: ["acme"],
        },
        unsafeAllowAllUsers: false,
      }),
      {
        listMemberIds: async () => new Set(["101", "103"]),
        currentLogin: async () => "bob",
        isActiveMember: async () => false,
      },
      new OrganizationLeaverStore(db),
      new AuthorizationStore(db),
      createLogger("test")
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, candidates: 3, leavers: 1, suspended: 1 });
    const suspended = await env.DB.prepare(
      "SELECT id, suspended_at FROM users WHERE suspended_at IS NOT NULL"
    ).all();
    expect(suspended.results).toEqual([{ id: "bob", suspended_at: 5_000 }]);
    const sessions = await env.DB.prepare("SELECT userId FROM auth_sessions ORDER BY userId").all();
    expect(sessions.results.map((row) => row.userId)).toEqual(["ann", "cat"]);
    const audit = await env.DB.prepare(
      `SELECT principal_kind, actor_service_snapshot, target_user_id_snapshot, reason_code,
              operation_result, metadata_json
         FROM authorization_audit_events WHERE action = 'workspace.member_status_updated'`
    ).all();
    expect(audit.results).toHaveLength(1);
    const { metadata_json: metadata, ...row } = audit.results[0]!;
    expect(row).toEqual({
      principal_kind: "service",
      actor_service_snapshot: ORGANIZATION_SWEEP_SERVICE,
      target_user_id_snapshot: "bob",
      reason_code: ORGANIZATION_SWEEP_REASON_CODE,
      operation_result: "applied",
    });
    expect(JSON.parse(metadata as string).requested).toEqual({
      suspended: true,
      trigger: "github_organization_membership_sweep",
      organizations: "acme",
    });
  });
});
