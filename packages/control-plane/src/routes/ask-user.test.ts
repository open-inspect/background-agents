import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../types";
import { handleAskUser } from "./session-runtime-proxy";
import type { SessionRouteContext } from "./session-route";

const getGlobal = vi.hoisted(() => vi.fn());

vi.mock("../db/integration-settings", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    IntegrationSettingsStore: vi.fn().mockImplementation(function () {
      return { getGlobal };
    }),
  };
});

function setup() {
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, questionId: "q1" }));
  const ctx = { db: {}, sessionRuntime: { fetch } } as unknown as SessionRouteContext;
  const call = (body: unknown) =>
    handleAskUser(
      new Request("http://x/sessions/s1/ask-user", { method: "POST", body: JSON.stringify(body) }),
      {} as Env,
      { id: "s1" },
      ctx
    );
  return { fetch, call };
}

describe("POST /sessions/:id/ask-user", () => {
  beforeEach(() => vi.clearAllMocks());

  it("forwards the question to the session runtime when the setting is on", async () => {
    getGlobal.mockResolvedValue({ defaults: { askUserTool: true } });
    const { fetch, call } = setup();

    const response = await call({ question: "Which?", options: ["a", "b"], channel: "C999" });

    expect(response.status).toBe(200);
    const forwarded = JSON.parse(fetch.mock.calls[0][2].body);
    expect(forwarded).toEqual({ question: "Which?", options: ["a", "b"] });
    expect(fetch.mock.calls[0][1]).toBe("/internal/ask-user");
  });

  it.each([undefined, { defaults: {} }, { defaults: { askUserTool: false } }])(
    "refuses when the setting is off (%j)",
    async (stored) => {
      getGlobal.mockResolvedValue(stored);
      const { fetch, call } = setup();

      const response = await call({ question: "Which?" });

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: "feature_disabled" });
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("rejects an invalid body before reaching the session", async () => {
    getGlobal.mockResolvedValue({ defaults: { askUserTool: true } });
    const { fetch, call } = setup();

    expect((await call({ question: "" })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});
