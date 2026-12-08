import { TEST_MODELS } from "@open-inspect/shared/models";
import {
  agentDetailResponseSchema,
  listAgentsResponseSchema,
} from "@open-inspect/shared/types/agents";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { env, SELF } from "cloudflare:test";
import { AgentStore, SessionAgentStore } from "../../src/db/agents";
import { SessionIndexStore } from "../../src/db/session-index";
import { SkillStore } from "../../src/db/skills";
import { inheritedPin, resolvedPin } from "../../src/session/pinned";
import { resolveManagedSkills } from "../../src/session/skill-resolution";
import { GitHubSourceControlProvider } from "../../src/source-control/providers/github-provider";
import { cleanD1Tables } from "./cleanup";
import { initNamedSessionDO, seedSandboxAuthHash, serviceFetch } from "./helpers";

const MEMBER = { as: { userId: "55555555555555555555555555555555", role: "member" as const } };

const skillContent = {
  description: "Review checklist",
  body: "# Review\n",
  license: null,
  compatibility: null,
  metadata: {},
  files: [],
};

function postAgent(body: unknown, init: Parameters<typeof serviceFetch>[1] = {}) {
  return serviceFetch("https://test.local/agents", {
    ...init,
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("custom agents", () => {
  beforeEach(cleanD1Tables);

  it("creates, lists, updates and deletes agents", async () => {
    const created = await postAgent({
      name: "Security Reviewer",
      description: "Reviews changes for security issues",
      instructions: "Check every change for injection risks.",
      model: TEST_MODELS.default,
    });
    expect(created.status).toBe(201);
    const { agent } = agentDetailResponseSchema.parse(await created.json());
    expect(agent).toMatchObject({
      name: "Security Reviewer",
      instructions: "Check every change for injection risks.",
      skillIds: [],
      repositories: [],
      model: TEST_MODELS.default,
      reasoningEffort: null,
    });

    const listed = listAgentsResponseSchema.parse(
      await (await serviceFetch("https://test.local/agents")).json()
    );
    expect(listed.agents.map((entry) => entry.id)).toEqual([agent.id]);

    const updated = await serviceFetch(`https://test.local/agents/${agent.id}`, {
      method: "PUT",
      body: JSON.stringify({ name: "Security Reviewer", instructions: "Be brief." }),
    });
    expect(updated.status).toBe(200);
    expect(agentDetailResponseSchema.parse(await updated.json()).agent).toMatchObject({
      instructions: "Be brief.",
      model: null,
    });

    const duplicate = await postAgent({ name: "security reviewer" });
    expect(duplicate.status).toBe(409);

    const deleted = await serviceFetch(`https://test.local/agents/${agent.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);
    expect((await serviceFetch(`https://test.local/agents/${agent.id}`)).status).toBe(404);
  });

  it("rejects unknown models and reasoning effort without a model", async () => {
    expect((await postAgent({ name: "Bad model", model: "nope/never" })).status).toBe(400);
    expect((await postAgent({ name: "Bad effort", reasoningEffort: "high" })).status).toBe(400);
  });

  it("lets members read agents but not manage them", async () => {
    await new AgentStore(env.DB).create(
      {
        name: "Docs writer",
        description: "",
        instructions: "",
        skillIds: [],
        repositories: [],
        model: null,
        reasoningEffort: null,
      },
      "user_1"
    );
    const listed = await serviceFetch("https://test.local/agents", MEMBER);
    expect(listed.status).toBe(200);
    expect((await postAgent({ name: "Nope" }, MEMBER)).status).toBe(403);
  });

  it("adds an agent's enabled skills whatever their assignments", async () => {
    const skills = new SkillStore(env.DB);
    const global = await skills.create(
      { name: "global-skill", content: skillContent, assignments: [{ type: "global" }] },
      "user_1"
    );
    const unassigned = await skills.create(
      { name: "agent-skill", content: skillContent, assignments: [] },
      "user_1"
    );
    const disabled = await skills.create(
      { name: "disabled-skill", content: skillContent, assignments: [] },
      "user_1"
    );
    await skills.setEnabled(disabled.id, { enabled: false }, "user_1");

    const manifest = await resolveManagedSkills(
      env.DB,
      { repositories: [], environmentId: null },
      { mode: "all" },
      "user_1",
      [unassigned.id, disabled.id, global.id]
    );
    expect(manifest.skills.map((skill) => skill.name)).toEqual(["agent-skill", "global-skill"]);

    const none = await resolveManagedSkills(
      env.DB,
      { repositories: [], environmentId: null },
      { mode: "none" },
      "user_1",
      [unassigned.id]
    );
    expect(none.skills.map((skill) => skill.skillId)).toEqual([unassigned.id]);
  });

  it("pins the agent with the session, copies it to children and serves it in boot context", async () => {
    const sessions = new SessionIndexStore(env.DB);
    const base = {
      title: null,
      ownerTeamId: null,
      visibility: "workspace" as const,
      repoOwner: null,
      repoName: null,
      model: TEST_MODELS.default,
      reasoningEffort: null,
      baseBranch: null,
      status: "created" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await sessions.create({
      ...base,
      id: "agent-parent",
      agent: resolvedPin({
        agentId: "agent_1",
        name: "Reviewer",
        instructions: "Review for security issues.",
      }),
    });
    await sessions.create({
      ...base,
      id: "agent-child",
      parentSessionId: "agent-parent",
      agent: inheritedPin("agent-parent"),
    });
    await sessions.create({ ...base, id: "no-agent" });
    await sessions.create({
      ...base,
      id: "no-agent-child",
      parentSessionId: "no-agent",
      agent: inheritedPin("no-agent"),
    });

    const store = new SessionAgentStore(env.DB);
    await expect(store.get("agent-child")).resolves.toEqual({
      agentId: "agent_1",
      name: "Reviewer",
      instructions: "Review for security issues.",
    });
    await expect(store.get("no-agent-child")).resolves.toBeNull();
  });

  it("refuses a session with an unknown agent or outside the agent's repositories", async () => {
    vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
      repoId: 42,
      repoOwner: "acme",
      repoName: "web-app",
      defaultBranch: "main",
    });
    const agent = await new AgentStore(env.DB).create(
      {
        name: "API only",
        description: "",
        instructions: "",
        skillIds: [],
        repositories: [{ repoOwner: "acme", repoName: "api" }],
        model: null,
        reasoningEffort: null,
      },
      "user_1"
    );
    const missing = await serviceFetch("https://test.local/sessions", {
      method: "POST",
      body: JSON.stringify({
        model: TEST_MODELS.default,
        repoOwner: "acme",
        repoName: "web-app",
        agentId: "missing",
      }),
    });
    expect(missing.status).toBe(404);

    const outside = await serviceFetch("https://test.local/sessions", {
      method: "POST",
      body: JSON.stringify({
        model: TEST_MODELS.default,
        repoOwner: "acme",
        repoName: "web-app",
        agentId: agent.id,
      }),
    });
    expect(outside.status).toBe(400);
    await expect(outside.json()).resolves.toMatchObject({ code: "agent_repository_not_allowed" });
  });

  it("creates a session with an agent and serves its instructions to the sandbox", async () => {
    vi.spyOn(GitHubSourceControlProvider.prototype, "checkRepositoryAccess").mockResolvedValue({
      repoId: 42,
      repoOwner: "acme",
      repoName: "web-app",
      defaultBranch: "main",
    });
    const agent = await new AgentStore(env.DB).create(
      {
        name: "Web reviewer",
        description: "",
        instructions: "Always run the web tests.",
        skillIds: [],
        repositories: [{ repoOwner: "acme", repoName: "web-app" }],
        model: TEST_MODELS.default,
        reasoningEffort: null,
      },
      "user_1"
    );
    const created = await serviceFetch("https://test.local/sessions", {
      method: "POST",
      body: JSON.stringify({ repoOwner: "acme", repoName: "web-app", agentId: agent.id }),
    });
    expect(created.status).toBe(201);
    const { sessionId } = await created.json<{ sessionId: string }>();
    const session = await new SessionIndexStore(env.DB).get(sessionId);
    expect(session?.model).toBe(TEST_MODELS.default);

    const { stub } = await initNamedSessionDO(sessionId);
    await seedSandboxAuthHash(stub, { authToken: "agent-sandbox-token", sandboxId: "sandbox-1" });
    const context = await SELF.fetch(`https://test.local/sessions/${sessionId}/sandbox-memory`, {
      headers: { Authorization: "Bearer agent-sandbox-token" },
    });
    expect(context.status).toBe(200);
    const { rendered } = await context.json<{ rendered: string }>();
    expect(rendered.startsWith("# Agent: Web reviewer\n")).toBe(true);
    expect(rendered).toContain("Always run the web tests.");
  });
});
