import { describe, expect, it } from "vitest";
import type { SqlDatabase, SqlStatement } from "../db/sql-database";
import {
  assertProviderSelectionsFitHarness,
  ProviderSelectionError,
  selectSessionProviderSelections,
} from "./provider-selections";
import { ProviderAccountSelectionPolicyError } from "./selection-policy";

/** A database with no provider accounts or keys: every pinned id is "removed". */
function emptyDatabase(): SqlDatabase {
  return {
    prepare(): SqlStatement {
      const statement: SqlStatement = {
        bind: () => statement,
        first: async () => null,
        all: async () => ({ results: [], meta: { changes: 0 } }),
        run: async () => ({ results: [], meta: { changes: 0 } }),
      };
      return statement;
    },
    batch: async () => [],
  } as unknown as SqlDatabase;
}

const ACCOUNT_ID = "d".repeat(32);

describe("assertProviderSelectionsFitHarness", () => {
  it("rejects a subscription account the harness cannot use for a provider it runs", () => {
    expect(() =>
      assertProviderSelectionsFitHarness("opencode", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).toThrow(ProviderSelectionError);
    expect(() =>
      assertProviderSelectionsFitHarness("opencode", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).toThrow("choose an Anthropic API key or the default");
  });

  it("accepts modes the harness supports", () => {
    expect(() =>
      assertProviderSelectionsFitHarness("claude", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).not.toThrow();
    expect(() =>
      assertProviderSelectionsFitHarness("opencode", {
        anthropic: { mode: "api_key" },
        openai: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).not.toThrow();
  });

  it("leaves selections for providers the harness does not run", () => {
    expect(() =>
      assertProviderSelectionsFitHarness("codex", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).not.toThrow();
  });
});

describe("selectSessionProviderSelections", () => {
  const removedOpenAI = { openai: { mode: "provider_account" as const, accountId: ACCOUNT_ID } };

  it("refuses a removed pin for the session model's provider", async () => {
    await expect(
      selectSessionProviderSelections(emptyDatabase(), removedOpenAI, "openai")
    ).rejects.toBeInstanceOf(ProviderAccountSelectionPolicyError);
  });

  it("drops a removed pin for another provider and keeps usable pins", async () => {
    await expect(
      selectSessionProviderSelections(
        emptyDatabase(),
        { ...removedOpenAI, xai: { mode: "api_key" } },
        "anthropic"
      )
    ).resolves.toEqual({ selections: { xai: { mode: "api_key" } }, dropped: ["openai"] });
    await expect(
      selectSessionProviderSelections(emptyDatabase(), removedOpenAI, "noop")
    ).resolves.toEqual({ selections: {}, dropped: ["openai"] });
  });
});
