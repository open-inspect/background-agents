// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Repo } from "@/hooks/use-repos";
import { parseNewSessionLinkQuery } from "@/lib/new-session-link";
import { RepositoriesSettings } from "./repositories-settings";

const mocks = vi.hoisted(() => ({
  repos: { repos: [] as Repo[], loading: false, error: undefined as unknown },
}));

vi.mock("@/hooks/use-repos", () => ({
  useRepos: () => mocks.repos,
}));

function repo(fullName: string, description: string | null = null): Repo {
  const separator = fullName.lastIndexOf("/");
  return {
    id: fullName.length + (description?.length ?? 0),
    fullName,
    owner: fullName.slice(0, separator),
    name: fullName.slice(separator + 1),
    description,
    private: true,
    defaultBranch: "main",
  };
}

afterEach(cleanup);

describe("RepositoriesSettings", () => {
  it("links each repository to an onboarding session for it", () => {
    mocks.repos = {
      repos: [repo("acme/web", "Marketing site"), repo("group/subgroup/tool")],
      loading: false,
      error: undefined,
    };
    render(<RepositoriesSettings />);

    expect(screen.getByText("Marketing site")).toBeInTheDocument();
    const onboard = screen.getByRole("link", { name: "Onboard group/subgroup/tool" });
    const href = onboard.getAttribute("href") ?? "";
    expect(parseNewSessionLinkQuery(href.slice(1))).toMatchObject({
      repositories: ["group/subgroup/tool"],
      prompt: "Use the onboard-repository skill to onboard group/subgroup/tool.",
      source: "onboarding",
    });
  });

  it("filters repositories by name and description", async () => {
    const user = userEvent.setup();
    mocks.repos = {
      repos: [repo("acme/web", "Marketing site"), repo("acme/api", "Billing service")],
      loading: false,
      error: undefined,
    };
    render(<RepositoriesSettings />);

    await user.type(screen.getByRole("searchbox", { name: "Search repositories" }), "billing");
    expect(screen.queryByText("acme/web")).not.toBeInTheDocument();
    expect(screen.getByText("acme/api")).toBeInTheDocument();

    await user.clear(screen.getByRole("searchbox", { name: "Search repositories" }));
    await user.type(screen.getByRole("searchbox", { name: "Search repositories" }), "nothing");
    expect(screen.getByText("No repositories match your search.")).toBeInTheDocument();
  });

  it("shows loading and empty states", () => {
    mocks.repos = { repos: [], loading: true, error: undefined };
    const { rerender } = render(<RepositoriesSettings />);
    expect(screen.getByRole("status", { name: "Loading repositories" })).toBeInTheDocument();

    mocks.repos = { repos: [], loading: false, error: undefined };
    rerender(<RepositoriesSettings />);
    expect(
      screen.getByText(
        "No repositories found. Install the GitHub App on repositories to get started."
      )
    ).toBeInTheDocument();
  });

  it("reports a failed load", () => {
    mocks.repos = { repos: [], loading: false, error: new Error("nope") };
    render(<RepositoriesSettings />);
    expect(screen.getByText("Failed to load repositories.")).toBeInTheDocument();
  });
});
