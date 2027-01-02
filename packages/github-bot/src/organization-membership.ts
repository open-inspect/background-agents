import {
  GITHUB_ORGANIZATION_MEMBER_REMOVED_PATH,
  type GitHubOrganizationMemberRemoved,
} from "@open-inspect/shared/types/github-organization-membership";
import { signedControlPlaneFetch } from "./internal-auth";
import type { Logger } from "./logger";
import type { HandlerResult } from "./session-startup";
import type { OrganizationMemberRemovedPayload } from "./payload-schemas";
import type { Env } from "./types";

/**
 * Tells the control plane that someone left a GitHub organization so it can recheck their access.
 * The control plane decides whether the organization matters and whether to suspend; a failure
 * throws so the delivery is not marked handled and can be redelivered.
 */
export async function handleOrganizationMemberRemoved(
  env: Env,
  log: Logger,
  payload: OrganizationMemberRemovedPayload,
  traceId: string
): Promise<HandlerResult> {
  const removal: GitHubOrganizationMemberRemoved = {
    organization: payload.organization.login,
    user: { id: String(payload.membership.user.id), login: payload.membership.user.login },
  };
  const response = await signedControlPlaneFetch(env, {
    method: "POST",
    url: `https://internal${GITHUB_ORGANIZATION_MEMBER_REMOVED_PATH}`,
    body: JSON.stringify(removal),
    traceId,
  });
  if (!response.ok) {
    throw new Error(`Organization member removal recheck failed: ${response.status}`);
  }

  const result: unknown = await response.json().catch(() => null);
  log.info("handler.organization_member_removed", {
    trace_id: traceId,
    organization: removal.organization,
    recheck_status: recheckStatus(result),
  });
  return { outcome: "processed", handler_action: "organization_member_removed" };
}

function recheckStatus(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("status" in result)) return undefined;
  return typeof result.status === "string" ? result.status : undefined;
}
