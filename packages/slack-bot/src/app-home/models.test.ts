import { describe, expect, it, vi } from "vitest";
import { TEST_MODELS, type ValidModel } from "@open-inspect/shared/models";
import type { Env } from "../types";
import { getAuthoritativeModelAvailability, selectableModels } from "./models";

function envReturning(body: unknown): Env {
  return {
    SERVICE_AUTH_SECRET: "test-secret",
    CONTROL_PLANE: { fetch: vi.fn(async () => Response.json(body)) },
  } as unknown as Env;
}

const noop = { id: "noop", apiKey: true, subscription: false } as const;
const claudeSubscription = { id: "anthropic", apiKey: false, subscription: true } as const;

describe("getAuthoritativeModelAvailability", () => {
  it("reads provider connections and drops unknown ids", async () => {
    expect(
      await getAuthoritativeModelAvailability(
        envReturning({
          enabledModels: [TEST_MODELS.default],
          connectedProviders: ["noop"],
          providerConnections: [noop, { id: "future-provider", apiKey: true, subscription: false }],
        })
      )
    ).toEqual({ enabledModels: [TEST_MODELS.default], providerConnections: [noop] });
  });

  it("treats a missing or malformed connection list as unknown", async () => {
    // An older control plane sends only `connectedProviders`.
    for (const providerConnections of [undefined, "noop", null]) {
      expect(
        await getAuthoritativeModelAvailability(
          envReturning({
            enabledModels: [TEST_MODELS.default],
            connectedProviders: ["noop"],
            providerConnections,
          })
        )
      ).toEqual({ enabledModels: [TEST_MODELS.default] });
    }
  });
});

describe("selectableModels", () => {
  it("keeps enabled models from connected providers in admin order", () => {
    expect(
      selectableModels(
        {
          enabledModels: [TEST_MODELS.reasoning, "anthropic/claude-haiku-4-5", TEST_MODELS.default],
          providerConnections: [noop],
        },
        "opencode"
      )
    ).toEqual([TEST_MODELS.reasoning, TEST_MODELS.default]);
  });

  it("keeps every enabled model when connection status is unknown", () => {
    expect(selectableModels({ enabledModels: ["anthropic/claude-haiku-4-5"] }, "opencode")).toEqual(
      ["anthropic/claude-haiku-4-5"]
    );
  });

  it("counts a Claude subscription only for a harness that can use it", () => {
    const availability = {
      enabledModels: ["anthropic/claude-haiku-4-5", TEST_MODELS.default] as ValidModel[],
      providerConnections: [noop, claudeSubscription],
    };
    expect(selectableModels(availability, "opencode")).toEqual([TEST_MODELS.default]);
    expect(selectableModels(availability, "claude")).toEqual([
      "anthropic/claude-haiku-4-5",
      TEST_MODELS.default,
    ]);
  });
});
