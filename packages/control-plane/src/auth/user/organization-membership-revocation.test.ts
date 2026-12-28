import { describe, expect, it, vi } from "vitest";
import type { AuthorizationMutationOutcome } from "../../db/authorization-store";
import { OAuthProviderError } from "./providers/types";
import { GitHubAttributionUnavailableError } from "../../source-control/github-credential-authority";
import {
  AdmissionDeniedError,
  AdmissionPolicy,
  AdmissionUnavailableError,
  type AdmissionPolicyConfig,
} from "./admission-policy";
import {
  ORGANIZATION_MEMBER_REMOVED_REASON_CODE,
  recheckRemovedOrganizationMember,
  type OrganizationMemberRemovalDependencies,
} from "./organization-membership-revocation";

const POLICY_CONFIG: AdmissionPolicyConfig = {
  allowedGitHubUsers: [],
  allowedEmails: [],
  allowedEmailDomains: [],
  allowedGitHubOrganizations: ["acme"],
  unsafeAllowAllUsers: false,
};

const REMOVAL = { organization: "Acme", user: { id: "583231", login: "octocat" } };
const IDENTITY = { id: "identity-1", userId: "user-1" };
const ACTIVE = { userId: "user-1", suspendedAt: null, role: { id: "role-member" } };

function dependencies(
  overrides: {
    policy?: () => Promise<AdmissionPolicy>;
    identity?: typeof IDENTITY | null;
    authorization?: unknown;
    accountInfo?: () => Promise<unknown>;
    suspension?: AuthorizationMutationOutcome;
  } = {}
) {
  const accountClient = {
    listUserAccounts: vi.fn(),
    refreshToken: vi.fn(),
    getAccessToken: vi.fn(async () => ({ accessToken: "ghu_token" })),
    accountInfo: vi.fn(overrides.accountInfo ?? (async () => ({ account: {} }))),
  };
  const getEffectiveAuthorization = vi.fn(async () =>
    "authorization" in overrides ? overrides.authorization : ACTIVE
  );
  const suspendMemberAsService = vi.fn(
    async () => overrides.suspension ?? ({ status: "applied" } as const)
  );
  const deps = {
    service: "github-bot",
    requestId: "request-1",
    now: () => 1_000,
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    loadPolicy: overrides.policy ?? (async () => new AdmissionPolicy(POLICY_CONFIG)),
    users: {
      getIdentity: vi.fn(async () => ("identity" in overrides ? overrides.identity : IDENTITY)),
    },
    authorization: { getEffectiveAuthorization, suspendMemberAsService },
    accountClient,
  } as unknown as OrganizationMemberRemovalDependencies;
  return { deps, accountClient, getEffectiveAuthorization, suspendMemberAsService };
}

describe("recheckRemovedOrganizationMember", () => {
  it("suspends a member nothing admits any more, as the service, with the cause", async () => {
    const { deps, accountClient, suspendMemberAsService } = dependencies({
      accountInfo: async () => {
        throw new AdmissionDeniedError();
      },
    });

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toEqual({
      status: "suspended",
      userId: "user-1",
    });
    expect(deps.users.getIdentity).toHaveBeenCalledWith("github", "583231");
    expect(accountClient.accountInfo).toHaveBeenCalledWith({
      query: { accountId: "identity-1", userId: "user-1" },
    });
    expect(suspendMemberAsService).toHaveBeenCalledWith({
      targetUserId: "user-1",
      service: "github-bot",
      requestId: "request-1",
      now: 1_000,
      reasonCode: ORGANIZATION_MEMBER_REMOVED_REASON_CODE,
      cause: {
        trigger: "github_organization_member_removed",
        organization: "acme",
        githubUserId: "583231",
      },
    });
  });

  it("keeps a member that another rule still admits", async () => {
    const { deps, suspendMemberAsService } = dependencies();

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toEqual({
      status: "ignored",
      reason: "still_admitted",
    });
    expect(suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("ignores an organization the policy has no rule for without touching users or GitHub", async () => {
    const { deps, accountClient } = dependencies();

    await expect(
      recheckRemovedOrganizationMember(deps, { ...REMOVAL, organization: "elsewhere" })
    ).resolves.toEqual({ status: "ignored", reason: "organization_not_in_policy" });
    expect(deps.users.getIdentity).not.toHaveBeenCalled();
    expect(accountClient.getAccessToken).not.toHaveBeenCalled();
  });

  it("ignores someone with no linked GitHub account", async () => {
    const { deps, accountClient } = dependencies({ identity: null });

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toEqual({
      status: "ignored",
      reason: "no_matching_user",
    });
    expect(accountClient.getAccessToken).not.toHaveBeenCalled();
  });

  it.each([
    ["has no workspace role", { ...ACTIVE, role: null }],
    ["is already suspended", { ...ACTIVE, suspendedAt: 5 }],
    ["has no authorization record", null],
  ])("ignores a member who %s", async (_name, authorization) => {
    const { deps, accountClient, suspendMemberAsService } = dependencies({ authorization });

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toEqual({
      status: "ignored",
      reason: "no_active_membership",
    });
    expect(accountClient.getAccessToken).not.toHaveBeenCalled();
    expect(suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("does not suspend a member it holds no GitHub credential for", async () => {
    const { deps, accountClient, suspendMemberAsService } = dependencies();
    accountClient.getAccessToken.mockResolvedValue({ accessToken: "" });

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toEqual({
      status: "ignored",
      reason: "no_stored_credential",
    });
    expect(accountClient.accountInfo).not.toHaveBeenCalled();
    expect(suspendMemberAsService).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an unreadable policy",
      {
        policy: async () => {
          throw new AdmissionUnavailableError();
        },
      },
    ],
    [
      "an organization check GitHub could not answer",
      {
        accountInfo: async () => {
          throw new GitHubAttributionUnavailableError(new AdmissionUnavailableError());
        },
      },
    ],
  ])("reports %s as unavailable and suspends nobody", async (_name, overrides) => {
    const { deps, suspendMemberAsService } = dependencies(overrides);

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toEqual({
      status: "unavailable",
    });
    expect(suspendMemberAsService).not.toHaveBeenCalled();
    expect(deps.log.warn).toHaveBeenCalledOnce();
  });

  it("propagates an integrity failure instead of guessing", async () => {
    const failure = new OAuthProviderError("malformed_response", "GitHub returned a bad identity");
    const { deps, suspendMemberAsService } = dependencies({
      accountInfo: async () => {
        throw failure;
      },
    });

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).rejects.toBe(failure);
    expect(suspendMemberAsService).not.toHaveBeenCalled();
  });

  it.each([
    [
      "conflict",
      { status: "conflict" },
      { status: "suspension_refused", reason: "last_active_owner" },
    ],
    ["no_op", { status: "no_op" }, { status: "ignored", reason: "no_active_membership" }],
    [
      "member_not_found",
      { status: "member_not_found" },
      { status: "ignored", reason: "no_active_membership" },
    ],
  ] as const)("reports a %s suspension", async (_name, suspension, expected) => {
    const { deps } = dependencies({
      suspension,
      accountInfo: async () => {
        throw new AdmissionDeniedError();
      },
    });

    await expect(recheckRemovedOrganizationMember(deps, REMOVAL)).resolves.toMatchObject(expected);
  });
});
