import { describe, expect, it } from "vitest";
import { resolveScmSettings } from "./scm-settings-resolution";
import type { SqlDatabase } from "../db/sql-database";

/**
 * Minimal D1 stub over the `prepare(sql).bind(...args).first()` shape the
 * settings store uses. `rows` is keyed by table name so a test can seed the
 * global row, the per-repo row, or neither.
 */
function fakeDb(rows: { global?: object; repo?: object } = {}): {
  db: SqlDatabase;
  bindings: unknown[][];
} {
  const bindings: unknown[][] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => {
        bindings.push(args);
        const row = sql.includes("FROM settings") && args[0] === "repo" ? rows.repo : rows.global;
        const stored = row && {
          value_json: JSON.stringify(row),
          version: 1,
          updated_at: 1,
          updated_by_user_id_snapshot: null,
        };
        return { first: async () => stored ?? null };
      },
    }),
  } as unknown as SqlDatabase;
  return { db, bindings };
}

describe("resolveScmSettings", () => {
  it("keys the per-repo lookup by owner/name", async () => {
    const { db, bindings } = fakeDb();

    await resolveScmSettings(db, { repoOwner: "Acme", repoName: "Web" });

    expect(bindings).toContainEqual(["repo", "acme/web", "integrations", "scm"]);
  });

  it("merges global defaults with the per-repo override, override winning", async () => {
    const { db } = fakeDb({
      global: { defaults: { alwaysUseDraftMode: true, pullRequestLabel: "global" } },
      repo: { pullRequestLabel: "repo" },
    });

    await expect(resolveScmSettings(db, { repoOwner: "acme", repoName: "web" })).resolves.toEqual({
      alwaysUseDraftMode: true,
      pullRequestLabel: "repo",
    });
  });

  it("propagates storage failures so callers fail closed", async () => {
    const db = {
      prepare: () => {
        throw new Error("D1 unavailable");
      },
    } as unknown as SqlDatabase;

    await expect(resolveScmSettings(db, { repoOwner: "acme", repoName: "web" })).rejects.toThrow(
      "D1 unavailable"
    );
  });
});
