// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import { TEST_MODELS } from "@open-inspect/shared/models";
import type { Agent } from "@open-inspect/shared/types/agents";
import { AgentForm, agentFormValues, agentInputFromValues } from "./agent-form";

expect.extend(matchers);
afterEach(cleanup);

vi.mock("@/hooks/use-managed-skills", () => ({
  useSkills: () => ({ skills: [], loading: false }),
}));
vi.mock("@/hooks/use-repos", () => ({
  useRepos: () => ({ repos: [], loading: false }),
}));
vi.mock("@/hooks/use-enabled-models", () => ({
  useEnabledModels: () => ({ enabledModelOptions: [] }),
}));

const agent: Agent = {
  id: "agent_1",
  name: "Reviewer",
  description: "Reviews PRs",
  instructions: "Be thorough.",
  skillIds: ["skill_1"],
  repositories: [{ repoOwner: "group/subgroup", repoName: "api" }],
  model: TEST_MODELS.reasoning,
  reasoningEffort: "high",
  createdBy: "user_1",
  createdAt: 1,
  updatedAt: 1,
};

describe("agentInputFromValues", () => {
  it("round-trips an agent, splitting nested owners on the last slash", () => {
    expect(agentInputFromValues(agentFormValues(agent), agent)).toEqual({
      name: "Reviewer",
      description: "Reviews PRs",
      instructions: "Be thorough.",
      skillIds: ["skill_1"],
      repositories: [{ repoOwner: "group/subgroup", repoName: "api" }],
      model: TEST_MODELS.reasoning,
      reasoningEffort: "high",
    });
  });

  it("drops the reasoning effort when the model changes", () => {
    const values = { ...agentFormValues(agent), model: null };
    expect(agentInputFromValues(values, agent).reasoningEffort).toBeNull();
  });
});

describe("AgentForm", () => {
  it("requires a name before creating", async () => {
    const onSubmit = vi.fn();
    render(<AgentForm mode="create" submitting={false} onSubmit={onSubmit} onCancel={vi.fn()} />);
    const create = screen.getByRole("button", { name: "Create agent" });
    expect(create).toBeDisabled();

    await userEvent.type(screen.getByLabelText("Name"), "Docs writer");
    await userEvent.type(screen.getByLabelText("Instructions"), "Write docs.");
    await userEvent.click(create);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Docs writer", instructions: "Write docs.", model: null })
    );
  });

  it("shows the person's default model until one is chosen", () => {
    render(<AgentForm mode="create" submitting={false} onSubmit={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByLabelText("Model")).toHaveTextContent("Each person’s default");
    expect(
      screen.getByText("Uses the default model of whoever starts the session.")
    ).toBeInTheDocument();
  });
});
