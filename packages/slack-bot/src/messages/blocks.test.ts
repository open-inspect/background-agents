import { describe, expect, it } from "vitest";
import {
  STOP_SESSION_ACTION_ID,
  buildSettledWorkingMessage,
  buildStopRequestedWorkingMessage,
  buildWorkingMessage,
  withoutStopButton,
} from "./blocks";

const session = { sessionId: "session-1", webAppUrl: "https://app.test" };

function buttons(message: { blocks: Array<Record<string, unknown>> }) {
  const actions = message.blocks.find((block) => block.type === "actions") as
    { elements: Array<{ action_id: string; value?: string }> } | undefined;
  return actions?.elements ?? [];
}

describe("buildWorkingMessage Stop button", () => {
  it("renders Stop next to View Session only while the session is running", () => {
    expect(
      buttons(buildWorkingMessage({ ...session, running: true })).map((b) => b.action_id)
    ).toEqual(["view_session", STOP_SESSION_ACTION_ID]);
    expect(buttons(buildWorkingMessage(session)).map((b) => b.action_id)).toEqual(["view_session"]);
  });

  it("names the session on the button so a click stops that session", () => {
    const stop = buttons(buildWorkingMessage({ ...session, running: true })).find(
      (b) => b.action_id === STOP_SESSION_ACTION_ID
    );
    expect(stop?.value).toBe("session-1");
  });

  it("renders no actions without a session to link", () => {
    expect(buildWorkingMessage({ running: true }).blocks.some((b) => b.type === "actions")).toBe(
      false
    );
  });
});

describe("working message after the turn", () => {
  const running = buildWorkingMessage({ ...session, running: true });

  it("drops only the Stop button when the turn settles", () => {
    const settled = buildSettledWorkingMessage(running.blocks);
    expect(JSON.stringify(running.blocks)).toContain(STOP_SESSION_ACTION_ID);
    expect(JSON.stringify(settled.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
    expect(buttons(settled).map((b) => b.action_id)).toEqual(["view_session"]);
  });

  it("shows who asked to stop and keeps the Stop button until the turn settles", () => {
    const stopped = buildStopRequestedWorkingMessage(running.blocks, "U123");
    expect(JSON.stringify(stopped.blocks)).toContain(STOP_SESSION_ACTION_ID);
    expect(JSON.stringify(stopped.blocks)).toContain("Stop requested by <@U123>");
    expect(stopped.text).toContain("Stop requested by <@U123>");
    const settled = buildSettledWorkingMessage(stopped.blocks);
    expect(JSON.stringify(settled.blocks)).not.toContain(STOP_SESSION_ACTION_ID);
    expect(JSON.stringify(settled.blocks)).toContain("Stop requested by <@U123>");
  });

  it("removes an actions block that only held Stop", () => {
    const only = [
      { type: "actions", elements: [{ type: "button", action_id: STOP_SESSION_ACTION_ID }] },
    ];
    expect(withoutStopButton(only)).toEqual([]);
  });
});
