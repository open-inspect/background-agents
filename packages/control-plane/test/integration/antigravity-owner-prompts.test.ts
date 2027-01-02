import { TEST_MODELS } from "@open-inspect/shared/models";
import { OWNER_SUBSCRIPTION_PROMPT_MESSAGE } from "@open-inspect/shared/harnesses";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanD1Tables } from "./cleanup";
import { SessionInternalPaths } from "../../src/session/contracts";
import { initNamedSession, queryDO } from "./helpers";

async function prompt(
  stub: DurableObjectStub,
  author: { authorId: string; canonicalUserId: string | null }
) {
  return stub.fetch(`http://internal${SessionInternalPaths.prompt}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: "work", source: "web", ...author }),
  });
}

describe("Antigravity sessions accept prompts only from their owner", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await env.DB.prepare(
      `INSERT INTO settings (setting_category, key, value_json, version, created_at, updated_at)
       VALUES ('models', 'enabled_models', ?, 1, ?, ?)`
    )
      .bind(JSON.stringify([TEST_MODELS.default]), Date.now(), Date.now())
      .run();
  });

  it("refuses a collaborator's prompt and admits the owner's", async () => {
    const { stub } = await initNamedSession(`agy-owner-${crypto.randomUUID()}`, {
      harness: "antigravity",
      model: TEST_MODELS.default,
      userId: "agy-owner",
      canonicalUserId: "agy-owner",
    });

    const refused = await prompt(stub, { authorId: "agy-collab", canonicalUserId: "agy-collab" });
    expect(refused.ok).toBe(false);
    expect(await refused.text()).toContain(OWNER_SUBSCRIPTION_PROMPT_MESSAGE);

    const anonymous = await prompt(stub, { authorId: "agy-anon", canonicalUserId: null });
    expect(anonymous.ok).toBe(false);

    const admitted = await prompt(stub, { authorId: "agy-owner", canonicalUserId: "agy-owner" });
    expect(admitted.status).toBe(200);
    const messages = await queryDO<{ author_canonical_user_id: string | null }>(
      stub,
      "SELECT author_canonical_user_id FROM messages"
    );
    expect(messages.map((message) => message.author_canonical_user_id)).toEqual(["agy-owner"]);
  });

  it("follows the owner to the account their user was merged into", async () => {
    const name = `agy-merged-${crypto.randomUUID()}`;
    const { stub } = await initNamedSession(name, {
      harness: "antigravity",
      model: TEST_MODELS.default,
      userId: "agy-before-merge",
      canonicalUserId: "agy-before-merge",
    });
    // What a user merge does to the session: D1 moves, the session's own snapshot does not.
    await env.DB.prepare("UPDATE sessions SET user_id = ? WHERE id = ?")
      .bind("agy-after-merge", name)
      .run();

    const admitted = await prompt(stub, {
      authorId: "agy-after-merge",
      canonicalUserId: "agy-after-merge",
    });
    expect(admitted.status).toBe(200);
    const refused = await prompt(stub, {
      authorId: "agy-before-merge",
      canonicalUserId: "agy-before-merge",
    });
    expect(await refused.text()).toContain(OWNER_SUBSCRIPTION_PROMPT_MESSAGE);
  });

  it("leaves collaboration on other harnesses unchanged", async () => {
    const { stub } = await initNamedSession(`agy-other-harness-${crypto.randomUUID()}`, {
      model: TEST_MODELS.default,
      userId: "agy-owner",
      canonicalUserId: "agy-owner",
    });
    const admitted = await prompt(stub, { authorId: "agy-collab", canonicalUserId: "agy-collab" });
    expect(admitted.ok).toBe(true);
  });
});
