import type { ActorEnrollmentOutcome } from "@open-inspect/shared/types/actors";
import type { Env } from "../types";
import { resolveSlackActorIdentity, type SlackActorIdentity } from "../user-identity";
import { enrollActor } from "./control-plane-client";

const ENROLLMENT_REFUSAL_MESSAGES: Record<Exclude<ActorEnrollmentOutcome, "enrolled">, string> = {
  // A hidden profile email (e.g. Slack Connect), a missing scope, or a failed
  // users.info lookup all look the same here, so the reply names none of them.
  email_required:
    "I couldn't read the email on your Slack profile, so I can't link you to an Open-Inspect account. Please try again, or ask an admin to check that the bot can read Slack profile emails.",
  admission_denied:
    "Your account is not authorized to join this Open-Inspect workspace. Sign in on the web with the email on your Slack profile, or ask an administrator to check the admission allowlists.",
  unavailable: "Sorry, I couldn't verify your account right now. Please try again in a moment.",
};

/**
 * Resolve the sender's Slack identity and enroll it with its profile. The
 * control plane links a new actor to an existing user by email only when it
 * enrolls the actor, so this must succeed before any request carrying the
 * actor; otherwise the caller replies with `refusal` and stops.
 */
export async function resolveEnrolledSlackActor(
  env: Env,
  user: string,
  traceId: string | undefined
): Promise<{ ok: true; actor: SlackActorIdentity } | { ok: false; refusal: string }> {
  const actor = await resolveSlackActorIdentity(env.SLACK_BOT_TOKEN, user);
  const enrollment = await enrollActor(env, actor, traceId);
  return enrollment === "enrolled"
    ? { ok: true, actor }
    : { ok: false, refusal: ENROLLMENT_REFUSAL_MESSAGES[enrollment] };
}
