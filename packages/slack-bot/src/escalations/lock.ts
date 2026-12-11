/**
 * One lock per issue, held by a Durable Object so two clicks cannot both pass it: a DO runs one request
 * at a time, so its read-then-write of the expiry is atomic where a KV get/put is not.
 */
export const LOCK_TTL_MS = 5 * 60 * 1000;

export class EscalationLockDO {
  constructor(private readonly ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/release") {
      await this.ctx.storage.delete("until");
      return new Response("released");
    }
    const until = await this.ctx.storage.get<number>("until");
    if (until && until > Date.now()) return new Response("held", { status: 409 });
    await this.ctx.storage.put("until", Date.now() + LOCK_TTL_MS);
    return new Response("acquired");
  }
}

function stubFor(env: { ESCALATION_LOCK?: DurableObjectNamespace }, issueId: string) {
  if (!env.ESCALATION_LOCK) throw new Error("ESCALATION_LOCK binding is missing");
  return env.ESCALATION_LOCK.get(env.ESCALATION_LOCK.idFromName(issueId));
}

/** True when this caller now holds the issue's lock. */
export async function acquireLock(
  env: { ESCALATION_LOCK?: DurableObjectNamespace },
  issueId: string
): Promise<boolean> {
  const res = await stubFor(env, issueId).fetch("https://lock/acquire", { method: "POST" });
  return res.ok;
}

export async function releaseLock(
  env: { ESCALATION_LOCK?: DurableObjectNamespace },
  issueId: string
): Promise<void> {
  await stubFor(env, issueId).fetch("https://lock/release", { method: "POST" });
}
