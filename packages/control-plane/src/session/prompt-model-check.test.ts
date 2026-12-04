import { describe, expect, it, vi } from "vitest";
import { TEST_MODELS } from "@open-inspect/shared/models";
import type { SqlDatabase } from "../db/sql-database";
import { createPromptModelCheck, type PromptModelCheckDeps } from "./prompt-model-check";

function check(overrides: Partial<PromptModelCheckDeps> = {}) {
  const deps: PromptModelCheckDeps = {
    // Legacy harnesses never read the database here.
    db: {} as SqlDatabase,
    getHarness: () => "opencode",
    readProviderConnections: vi.fn(async () => [
      { id: "noop" as const, apiKey: true, subscription: false },
    ]),
    providerAuthenticationError: vi.fn(async () => null),
    log: { warn: vi.fn() },
    ...overrides,
  };
  return { deps, run: createPromptModelCheck(deps) };
}

describe("createPromptModelCheck", () => {
  it("passes a connected model and then asks for provider auth", async () => {
    const { deps, run } = check();
    await expect(run(TEST_MODELS.default)).resolves.toBeNull();
    expect(deps.providerAuthenticationError).toHaveBeenCalledWith(TEST_MODELS.default);
  });

  it("returns the reason for a model whose provider is not connected", async () => {
    const { deps, run } = check();
    await expect(run("anthropic/claude-sonnet-4-6")).resolves.toContain("Model Providers");
    expect(deps.providerAuthenticationError).not.toHaveBeenCalled();
  });

  it("uses the harness to decide what counts as connected", async () => {
    const readProviderConnections = async () => [
      { id: "anthropic" as const, apiKey: false, subscription: true },
    ];
    await expect(
      check({ readProviderConnections }).run("anthropic/claude-sonnet-4-6")
    ).resolves.toContain("API key");
    await expect(
      check({ readProviderConnections, getHarness: () => "claude" }).run(
        "anthropic/claude-sonnet-4-6"
      )
    ).resolves.toBeNull();
  });

  it("treats an unreadable connection status as unknown instead of throwing", async () => {
    const { deps, run } = check({
      readProviderConnections: async () => {
        throw new Error("d1 unavailable");
      },
    });
    await expect(run("anthropic/claude-sonnet-4-6")).resolves.toBeNull();
    expect(deps.log.warn).toHaveBeenCalledWith(
      "provider_connections.unavailable",
      expect.objectContaining({ error: "d1 unavailable" })
    );
    expect(deps.providerAuthenticationError).toHaveBeenCalled();
  });
});
