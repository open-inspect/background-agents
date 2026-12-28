/**
 * GitHub organization membership webhook route: the github-bot reports that a person was removed
 * from an organization, and the control plane rechecks the matching member against the admission
 * policy so a lost organization grant takes effect at once instead of at the next sign-in.
 */

import {
  GITHUB_ORGANIZATION_MEMBER_REMOVED_PATH,
  githubOrganizationMemberRemovedSchema,
} from "@open-inspect/shared/types/github-organization-membership";
import { Hono } from "hono";
import { admissionPolicyConfigFromEnv } from "../auth/user/admission-policy";
import { resolveEffectiveAdmissionPolicy } from "../auth/user/effective-admission-policy";
import {
  recheckRemovedOrganizationMember,
  type OrganizationMemberRemovalOutcome,
} from "../auth/user/organization-membership-revocation";
import { AdmissionPolicyStore } from "../db/admission-policy-store";
import { AuthorizationStore } from "../db/authorization-store";
import { UserStore } from "../db/user-store";
import { error, json } from "../http/responses";
import { createLogger, parseLogLevel } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { parseBody } from "../routes/body";
import type { RequestContext } from "../routes/shared";
import { GITHUB_SERVICE_ROUTE, serviceAuthorized } from "../routes/shared";
import type { Env } from "../types";

const GITHUB_BOT_SERVICE = "github-bot";

async function handleOrganizationMemberRemoved(
  request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  const removal = await parseBody(request, githubOrganizationMemberRemovedSchema);
  if (removal instanceof Response) return removal;
  if (!ctx.getUserAuth) throw new Error("User authentication runtime is unavailable");

  const log = createLogger(
    "webhook:github-organization",
    { trace_id: ctx.trace_id, request_id: ctx.request_id },
    parseLogLevel(env.LOG_LEVEL)
  );
  const admissionStore = new AdmissionPolicyStore(ctx.db);
  const outcome = await recheckRemovedOrganizationMember(
    {
      service: GITHUB_BOT_SERVICE,
      requestId: ctx.request_id,
      now: Date.now,
      log,
      loadPolicy: () =>
        resolveEffectiveAdmissionPolicy(admissionPolicyConfigFromEnv(env), admissionStore),
      users: new UserStore(ctx.db),
      authorization: new AuthorizationStore(ctx.db),
      accountClient: ctx.getUserAuth().api,
    },
    removal
  );

  logOutcome(log, removal.organization, outcome);
  // Only an unreadable policy or credential is worth a retry; every other outcome is final.
  return outcome.status === "unavailable"
    ? error("Membership recheck unavailable", 503)
    : json(outcome);
}

function logOutcome(
  log: ReturnType<typeof createLogger>,
  organization: string,
  outcome: OrganizationMemberRemovalOutcome
): void {
  const fields = {
    event: "auth.organization_member_removed",
    organization,
    outcome: outcome.status,
    reason: "reason" in outcome ? outcome.reason : undefined,
    user_id: "userId" in outcome ? outcome.userId : undefined,
  };
  if (outcome.status === "suspension_refused") {
    log.warn(
      "Organization member removal left an Owner who no longer passes admission for a person to handle",
      fields
    );
  } else {
    log.info("Organization member removal handled", fields);
  }
}

export const githubOrganizationEventRoutes = new Hono<ControlPlaneHonoEnv>();

githubOrganizationEventRoutes.post(
  GITHUB_ORGANIZATION_MEMBER_REMOVED_PATH,
  admit({ ...GITHUB_SERVICE_ROUTE, authorization: serviceAuthorized(GITHUB_BOT_SERVICE) }),
  (c) => dispatch(c, handleOrganizationMemberRemoved)
);
