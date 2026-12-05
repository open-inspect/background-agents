import { describe, expect, it } from "vitest";
import { MAX_CLASSIFICATION_PROMPT_CHARS } from "@open-inspect/shared/classification";
import type { Environment } from "@open-inspect/shared/types/environments";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import { buildClassificationPrompt } from "./prompt";
import type { ThreadContext } from "../types";

function repo(i: number, description = "d".repeat(410)): RepoConfig {
  const name = `repo-${i}`;
  return {
    id: `acme/${name}`,
    owner: "acme",
    name,
    fullName: `acme/${name}`,
    displayName: name,
    description,
    defaultBranch: "main",
    private: false,
    aliases: [`alias-${i}`],
  };
}

function environment(i: number, description = "e".repeat(410)): Environment {
  return {
    id: `env_${i}`,
    name: `Env ${i}`,
    description,
    repositories: [{ repoOwner: "acme", repoName: `repo-${i}` }],
  } as unknown as Environment;
}

const context: ThreadContext = {
  channelId: "C1",
  channelName: "eng",
  channelDescription: "Engineering",
  threadTs: "1.0",
  previousMessages: ["first message", "second message"],
};

describe("buildClassificationPrompt", () => {
  it("keeps full target details when the prompt fits", () => {
    const prompt = buildClassificationPrompt(
      "Fix the login bug",
      { repos: [repo(1, "Alpha service")], environments: [environment(1, "Full stack")] },
      context
    );

    expect(prompt).toContain("  - Description: Alpha service");
    expect(prompt).toContain("  - Default branch: main");
    expect(prompt).toContain("## Available Environments");
    expect(prompt).toContain("  - Description: Full stack");
    expect(prompt).toContain("- second message");
    expect(prompt).not.toContain("[truncated]");
  });

  it("shortens target details, not the message or context, to fit a large catalog", () => {
    const repos = Array.from({ length: 450 }, (_, i) => repo(i));
    const environments = Array.from({ length: 50 }, (_, i) => environment(i));
    const message = "Fix the login bug in the auth service";
    const prompt = buildClassificationPrompt(message, { repos, environments }, context);

    expect(prompt.length).toBeLessThanOrEqual(MAX_CLASSIFICATION_PROMPT_CHARS);
    for (const r of repos) expect(prompt).toContain(`- **${r.id}**`);
    for (const e of environments) expect(prompt).toContain(`- **${e.id}**`);
    expect(prompt).toContain(`## User's Message\n${message}\n`);
    expect(prompt).toContain("**Channel Description**: Engineering");
    expect(prompt).toContain("- first message");
    expect(prompt).toContain("## Available Environments");
    expect(prompt).toContain("Respond with a JSON object");
  });

  it("drops the oldest thread messages before cutting the user's message", () => {
    const repos = Array.from({ length: 20 }, (_, i) => repo(i));
    const big = "m".repeat(MAX_CLASSIFICATION_PROMPT_CHARS / 2);
    const prompt = buildClassificationPrompt(
      "Fix the login bug",
      { repos, environments: [] },
      { ...context, previousMessages: [`old ${big}`, `new ${big}`, "latest"] }
    );

    expect(prompt.length).toBeLessThanOrEqual(MAX_CLASSIFICATION_PROMPT_CHARS);
    expect(prompt).not.toContain("- old ");
    expect(prompt).toContain("- latest");
    expect(prompt).toContain("## User's Message\nFix the login bug\n");
    for (const r of repos) expect(prompt).toContain(`- **${r.id}**`);
  });

  it("cuts an oversized message as a last resort and keeps every target ID", () => {
    const repos = Array.from({ length: 20 }, (_, i) => repo(i));
    const prompt = buildClassificationPrompt(
      "x".repeat(MAX_CLASSIFICATION_PROMPT_CHARS),
      { repos, environments: [environment(1)] },
      context
    );

    expect(prompt.length).toBeLessThanOrEqual(MAX_CLASSIFICATION_PROMPT_CHARS);
    expect(prompt).toContain("[truncated]");
    for (const r of repos) expect(prompt).toContain(`- **${r.id}**`);
    expect(prompt).toContain("- **env_1**");
  });
});
