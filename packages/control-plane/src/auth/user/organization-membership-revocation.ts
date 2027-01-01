import type { GitHubOrganizationMemberRemoved } from "@open-inspect/shared/types/github-organization-membership";
import type {
  AuthorizationMutationOutcome,
  AuthorizationStore,
} from "../../db/authorization-store";
import type { UserStore } from "../../db/user-store";
import type { Logger } from "../../logger";
import {
  GitHubAttributionUnavailableError,
  resolveGitHubAccountProfile,
  type ProviderAccountClient,
} from "../../source-control/github-credential-authority";
import {
  AdmissionDeniedError,
  AdmissionUnavailableError,
  type AdmissionPolicy,
} from "./admission-policy";

export const ORGANIZATION_MEMBER_REMOVED_REASON_CODE = "admission_revoked";
const ORGANIZATION_MEMBER_REMOVED_TRIGGER = "github_organization_member_removed";

export type OrganizationMemberRemovalOutcome =
  | {
      status: "ignored";
      reason:
        | "organization_not_in_policy"
        | "no_matching_user"
        | "no_active_membership"
        | "no_stored_credential"
        | "still_admitted";
    }
  | { status: "suspended"; userId: string }
  | { status: "suspension_refused"; reason: "owner"; userId: string }
  /** The policy or the member's GitHub credential could not be read; retrying may succeed. */
  | { status: "unavailable" };

export interface OrganizationMemberRemovalDependencies {
  readonly service: string;
  readonly requestId: string;
  readonly now: () => number;
  readonly log: Logger;
  readonly loadPolicy: () => Promise<AdmissionPolicy>;
  readonly users: Pick<UserStore, "getIdentity">;
  readonly authorization: Pick<
    AuthorizationStore,
    "getEffectiveAuthorization" | "suspendMemberAsService"
  >;
  readonly accountClient: ProviderAccountClient;
}

/**
 * Re-checks a member GitHub reports as removed from an organization against the current
 * admission policy, and suspends them when nothing admits them any more.
 *
 * The check is the sign-in one, run with the member's own stored GitHub credential, so a member
 * another rule still admits (a username, an email domain, another organization) stays active.
 * Only an organization the policy names is rechecked: a removal elsewhere cannot have changed
 * anyone's access, and rechecking would suspend people for an unrelated lapse. When the member
 * cannot be rechecked the answer is `unavailable`, never a suspension. An Owner is never
 * suspended here, whatever the recheck finds, so a forged or mistaken removal cannot take away
 * workspace ownership; the refusal is reported for a person to act on.
 */
export async function recheckRemovedOrganizationMember(
  deps: OrganizationMemberRemovalDependencies,
  removal: GitHubOrganizationMemberRemoved
): Promise<OrganizationMemberRemovalOutcome> {
  try {
    return await recheck(deps, removal);
  } catch (error) {
    if (error instanceof AdmissionUnavailableError) return unavailable(deps, removal, error);
    if (error instanceof GitHubAttributionUnavailableError) {
      return unavailable(deps, removal, error);
    }
    throw error;
  }
}

async function recheck(
  deps: OrganizationMemberRemovalDependencies,
  removal: GitHubOrganizationMemberRemoved
): Promise<OrganizationMemberRemovalOutcome> {
  const policy = await deps.loadPolicy();
  if (!policy.hasGitHubOrganizationRule(removal.organization)) {
    return { status: "ignored", reason: "organization_not_in_policy" };
  }

  const identity = await deps.users.getIdentity("github", removal.user.id);
  if (!identity) return { status: "ignored", reason: "no_matching_user" };
  const userId = identity.userId;

  const current = await deps.authorization.getEffectiveAuthorization(userId);
  if (!current || current.role === null || current.suspendedAt !== null) {
    return { status: "ignored", reason: "no_active_membership" };
  }

  try {
    const profile = await resolveGitHubAccountProfile(deps.accountClient, {
      accountId: identity.id,
      userId,
    });
    // Without a stored credential there is no sign-in evidence to recheck.
    if (profile === null) return { status: "ignored", reason: "no_stored_credential" };
    return { status: "ignored", reason: "still_admitted" };
  } catch (error) {
    if (!(error instanceof AdmissionDeniedError)) throw error;
  }

  const outcome = await deps.authorization.suspendMemberAsService({
    targetUserId: userId,
    service: deps.service,
    requestId: deps.requestId,
    now: deps.now(),
    reasonCode: ORGANIZATION_MEMBER_REMOVED_REASON_CODE,
    cause: {
      trigger: ORGANIZATION_MEMBER_REMOVED_TRIGGER,
      organization: removal.organization.toLowerCase(),
      githubUserId: removal.user.id,
    },
  });
  return suspensionResult(outcome, userId);
}

function suspensionResult(
  outcome: AuthorizationMutationOutcome,
  userId: string
): OrganizationMemberRemovalOutcome {
  switch (outcome.status) {
    case "applied":
      return { status: "suspended", userId };
    case "conflict":
      return { status: "suspension_refused", reason: "owner", userId };
    case "no_op":
    case "member_not_found":
      return { status: "ignored", reason: "no_active_membership" };
    case "actor_authorization_changed":
    case "role_not_found":
      throw new Error(`Unexpected suspension outcome: ${outcome.status}`);
  }
}

function unavailable(
  deps: OrganizationMemberRemovalDependencies,
  removal: GitHubOrganizationMemberRemoved,
  error: Error
): OrganizationMemberRemovalOutcome {
  deps.log.warn("GitHub organization member could not be rechecked", {
    event: "auth.organization_member_recheck_unavailable",
    organization: removal.organization,
    github_user_id: removal.user.id,
    error,
  });
  return { status: "unavailable" };
}
