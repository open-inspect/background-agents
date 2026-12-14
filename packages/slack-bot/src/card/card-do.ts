/**
 * The Durable Object that owns one session's card. The bot reaches it by
 * `SESSION_CARD.idFromName(sessionId)`; everything that reads or changes the
 * card goes through it, so the card has a single writer.
 */

import type { SlackPullRequestSnapshot } from "@open-inspect/shared/types/session-api";
import type { Env } from "../types";
import { SessionCardCore, type CardCreateInit } from "./core";
import type { CardEvent } from "./state";

export type CardOp =
  | { op: "get" }
  | { op: "create"; init: CardCreateInit }
  | { op: "event"; event: Exclude<CardEvent, { type: "pull_request" }> }
  | { op: "pull_request"; pullRequest: SlackPullRequestSnapshot }
  | { op: "release_merge_notice"; url: string }
  | { op: "rerender" }
  | { op: "step"; text: string | null };

/** Run one operation against a card; shared by the Durable Object and the tests' stand-in. */
export async function runCardOp(core: SessionCardCore, request: CardOp): Promise<unknown> {
  switch (request.op) {
    case "get":
      return { card: await core.get() };
    case "create":
      return { ok: await core.create(request.init) };
    case "event":
      return { card: await core.event(request.event) };
    case "pull_request":
      return await core.pullRequest(request.pullRequest);
    case "release_merge_notice":
      await core.releaseMergeNotice(request.url);
      return { ok: true };
    case "rerender":
      return { found: await core.rerender() };
    case "step":
      await core.step(request.text);
      return { ok: true };
  }
}

export class SessionCardDO {
  private readonly core: SessionCardCore;

  constructor(state: DurableObjectState, env: Env) {
    this.core = new SessionCardCore(state.storage, env);
  }

  async fetch(request: Request): Promise<Response> {
    return Response.json(await runCardOp(this.core, (await request.json()) as CardOp));
  }

  async alarm(): Promise<void> {
    await this.core.alarm();
  }
}
