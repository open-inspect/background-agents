import { TEST_MODELS } from "@open-inspect/shared/models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HARNESS } from "@open-inspect/shared/harnesses";
import type { Env } from "./types";
import {
  getAuthoritativeSlackSettings,
  getSlackSettings,
  resolveSlackDefaultModel,
} from "./slack-settings";

function makeEnv(fetch: ReturnType<typeof vi.fn>): Env {
  return {
    SERVICE_AUTH_SECRET: "test-secret",
    CONTROL_PLANE: { fetch },
  } as unknown as Env;
}

function settingsResponse(defaults: Record<string, unknown>) {
  return new Response(JSON.stringify({ settings: { defaults } }));
}

function captureWarnings() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return () => warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

describe("resolveSlackDefaultModel", () => {
  const retired = {
    harness: DEFAULT_HARNESS,
    retiredDefaultReplacement: "openai/gpt-6-sol",
  } as const;

  it("uses a retired default's replacement only when it is known to be enabled", () => {
    expect(resolveSlackDefaultModel(retired, ["openai/gpt-6-sol"])).toBe("openai/gpt-6-sol");
    expect(resolveSlackDefaultModel(retired, [TEST_MODELS.default])).toBeUndefined();
    expect(resolveSlackDefaultModel(retired, undefined)).toBeUndefined();
  });

  it("returns a current default even when it is disabled, so launches can refuse it", () => {
    const settings = { harness: DEFAULT_HARNESS, defaultModel: TEST_MODELS.reasoning };
    expect(resolveSlackDefaultModel(settings, [TEST_MODELS.default])).toBe(TEST_MODELS.reasoning);
  });
});

describe("getSlackSettings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the default model and session instructions from one fetch", async () => {
    const fetch = vi.fn().mockResolvedValue(
      settingsResponse({
        model: TEST_MODELS.default,
        sessionInstructions: "Prefer minimal diffs.",
      })
    );

    await expect(getSlackSettings(makeEnv(fetch))).resolves.toEqual({
      harness: DEFAULT_HARNESS,
      defaultModel: TEST_MODELS.default,
      sessionInstructions: "Prefer minimal diffs.",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns the configured harness", async () => {
    const fetch = vi.fn().mockResolvedValue(settingsResponse({ harness: "claude" }));

    const config = await getSlackSettings(makeEnv(fetch));
    expect(config.harness).toBe("claude");
  });

  it("returns the default harness when unset", async () => {
    const fetch = vi.fn().mockResolvedValue(settingsResponse({}));

    const config = await getSlackSettings(makeEnv(fetch));
    expect(config.harness).toBe("opencode");
  });

  it("drops an invalid default model", async () => {
    const fetch = vi.fn().mockResolvedValue(settingsResponse({ model: "not-a-model" }));

    const config = await getSlackSettings(makeEnv(fetch));
    expect(config.defaultModel).toBeUndefined();
  });

  it("keeps a retired default model apart as its replacement, without a second request", async () => {
    const fetch = vi.fn().mockResolvedValue(settingsResponse({ model: "openai/gpt-5.3-codex" }));

    await expect(getSlackSettings(makeEnv(fetch))).resolves.toEqual({
      harness: DEFAULT_HARNESS,
      retiredDefaultReplacement: "openai/gpt-6-sol",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns no instructions when unset", async () => {
    const fetch = vi.fn().mockResolvedValue(settingsResponse({}));

    const config = await getSlackSettings(makeEnv(fetch));
    expect(config.sessionInstructions).toBeUndefined();
  });

  it.each([{ settings: null }, { settings: {} }])(
    "returns an empty config without a warning when nothing is saved: %j",
    async (body) => {
      const warnings = captureWarnings();
      const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body)));

      await expect(getSlackSettings(makeEnv(fetch), "trace-1")).resolves.toEqual({
        harness: DEFAULT_HARNESS,
      });
      expect(warnings()).toEqual([]);
    }
  );

  it.each([{ settings: null }, { settings: {} }])(
    "accepts absent authoritative settings: %j",
    async (body) => {
      const fetch = vi.fn().mockResolvedValue(Response.json(body));
      await expect(getAuthoritativeSlackSettings(makeEnv(fetch))).resolves.toEqual({
        harness: DEFAULT_HARNESS,
      });
    }
  );

  it.each([
    ["HTTP error", () => new Response("unavailable", { status: 503 })],
    ["malformed response", () => Response.json({ settings: { defaults: { model: 123 } } })],
    ["invalid JSON", () => new Response("invalid")],
  ] as const)("returns unavailable authoritative settings on %s", async (_case, response) => {
    captureWarnings();
    const fetch = vi.fn().mockResolvedValue(response());
    await expect(getAuthoritativeSlackSettings(makeEnv(fetch))).resolves.toBeNull();
  });

  it("returns unavailable authoritative settings when the fetch throws", async () => {
    captureWarnings();
    const fetch = vi.fn().mockRejectedValue(new Error("network down"));
    await expect(getAuthoritativeSlackSettings(makeEnv(fetch))).resolves.toBeNull();
  });

  it("returns an empty config and warns on a malformed settings response", async () => {
    const warnings = captureWarnings();
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ settings: { defaults: { model: 123 } } })));

    await expect(getSlackSettings(makeEnv(fetch), "trace-1")).resolves.toEqual({
      harness: DEFAULT_HARNESS,
    });
    expect(warnings()).toEqual([
      expect.objectContaining({ msg: "slack_settings.invalid_response", trace_id: "trace-1" }),
    ]);
  });

  it("returns no instructions when whitespace-only", async () => {
    const fetch = vi.fn().mockResolvedValue(settingsResponse({ sessionInstructions: "   \n" }));

    const config = await getSlackSettings(makeEnv(fetch));
    expect(config.sessionInstructions).toBeUndefined();
  });

  it("returns an empty config and warns on a non-OK response", async () => {
    const warnings = captureWarnings();
    const fetch = vi.fn().mockResolvedValue(new Response("nope", { status: 500 }));

    await expect(getSlackSettings(makeEnv(fetch), "trace-1")).resolves.toEqual({
      harness: DEFAULT_HARNESS,
    });
    expect(warnings()).toEqual([
      expect.objectContaining({
        msg: "slack_settings.fetch_failed",
        trace_id: "trace-1",
        http_status: 500,
      }),
    ]);
  });

  it("returns an empty config and warns when the fetch throws", async () => {
    const warnings = captureWarnings();
    const fetch = vi.fn().mockRejectedValue(new Error("network down"));

    await expect(getSlackSettings(makeEnv(fetch), "trace-1")).resolves.toEqual({
      harness: DEFAULT_HARNESS,
    });
    expect(warnings()).toEqual([
      expect.objectContaining({
        msg: "slack_settings.fetch_error",
        trace_id: "trace-1",
        error_message: "network down",
      }),
    ]);
  });
});
