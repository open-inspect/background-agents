// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import { GITHUB_AUTOFIX_KNOWN_REVIEW_BOTS } from "@open-inspect/shared";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import type { EnrichedRepository } from "@open-inspect/shared/types/repository-catalog";
import {
  GITHUB_AUTOFIX_DEFAULTS,
  type GitHubBotSettings,
  type GitHubGlobalConfig,
} from "@open-inspect/shared/types/integrations";
import { GitHubIntegrationSettings } from "./github-integration-settings";

let search = "";
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
}));

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({ hasPermission: () => true }),
}));

expect.extend(matchers);

interface RepoSettingsEntry {
  repo: string;
  settings: GitHubBotSettings;
}

const { useSWRMock, mutateMock } = vi.hoisted(() => ({
  useSWRMock: vi.fn(),
  mutateMock: vi.fn(),
}));

vi.mock("swr", () => ({
  default: useSWRMock,
  mutate: mutateMock,
}));

const { enabledModelOptions } = vi.hoisted(() => ({
  enabledModelOptions: [
    {
      category: "Anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    },
    {
      category: "OpenAI",
      models: [
        { id: "openai/gpt-5.4", name: "GPT 5.4" },
        { id: "openai/gpt-5.6-sol", name: "GPT 5.6 Sol" },
      ],
    },
  ],
}));

const { modelState } = vi.hoisted(() => ({
  modelState: {
    providerConnections: undefined as ProviderConnection[] | undefined,
    accounts: [] as ModelProviderAccount[],
  },
}));

vi.mock("@/hooks/use-enabled-models", () => ({
  useEnabledModels: () => ({
    enabledModelOptions,
    providerConnections: modelState.providerConnections,
  }),
}));

vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({
    accounts: modelState.accounts,
    defaults: [],
    defaultsKnown: true,
    loading: false,
  }),
}));
vi.mock("@/hooks/use-model-providers", () => ({
  useModelProviders: () => ({ providers: [], loading: false }),
}));

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: toastError },
}));

// The check reads the App on load; its own tests cover that, and it would count as a fetch here.
vi.mock("./github-app-configuration-check", () => ({
  GitHubAppConfigurationCheck: ({ repositoryStatus }: { repositoryStatus?: ReactNode }) => (
    <>
      {repositoryStatus}
      <button type="button">Check App configuration</button>
    </>
  ),
}));

const fetchMock = vi.fn();

function setupSWR(opts: {
  global?: GitHubGlobalConfig | null;
  repos?: RepoSettingsEntry[];
  availableRepos?: EnrichedRepository[];
  globalLoading?: boolean;
  reposLoading?: boolean;
}) {
  useSWRMock.mockImplementation((key: string) => {
    if (key === "/api/integration-settings/github") {
      return {
        data: opts.global === undefined ? undefined : { settings: opts.global },
        isLoading: opts.globalLoading ?? false,
      };
    }
    if (key === "/api/integration-settings/github/repos") {
      return {
        data: { repos: opts.repos ?? [] },
        isLoading: opts.reposLoading ?? false,
      };
    }
    if (key === "/api/repos") {
      return {
        data: { repos: opts.availableRepos ?? [] },
        isLoading: false,
      };
    }
    return { data: undefined, isLoading: false };
  });
}

function repo(fullName: string): EnrichedRepository {
  return {
    fullName,
    private: false,
    description: null,
    htmlUrl: `https://github.com/${fullName}`,
    defaultBranch: "main",
  } as unknown as EnrichedRepository;
}

function okJson(body: unknown) {
  return {
    ok: true,
    json: async () => body,
  } as Response;
}

function providerAccount(provider: "openai" | "anthropic", id: string, displayName: string) {
  return {
    id,
    provider,
    displayName,
    externalAccountId: null,
    status: "active",
    createdBy: null,
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  } as ModelProviderAccount;
}

const CHATGPT_ACCOUNT_ID = "a".repeat(32);
const CLAUDE_ACCOUNT_ID = "b".repeat(32);

/** Opens the authentication provider select of the global section or of one repo row. */
function authProviderSelect(scope?: HTMLElement) {
  return scope
    ? within(scope).getByRole("combobox", { name: "Authentication provider" })
    : screen.getAllByRole("combobox", { name: "Authentication provider" })[0];
}

/** Picks a connection of a provider, or the unset choice when `provider` is omitted. */
async function chooseConnection(
  user: ReturnType<typeof userEvent.setup>,
  choice: { provider: string; option: string | RegExp } | { unset: string | RegExp },
  scope?: HTMLElement
) {
  await user.click(authProviderSelect(scope));
  if ("unset" in choice) {
    await user.click(await screen.findByRole("option", { name: choice.unset }));
    return;
  }
  const group = await screen.findByRole("group", { name: choice.provider });
  await user.click(within(group).getByRole("option", { name: choice.option }));
}

async function optionNames(user: ReturnType<typeof userEvent.setup>, combobox: HTMLElement) {
  await user.click(combobox);
  const names = (await screen.findAllByRole("option")).map((option) => option.textContent);
  await user.keyboard("{Escape}");
  return names;
}

function repoOverrideRow(fullName: string) {
  return screen.getByText(fullName).closest("div")!.parentElement!;
}

function autoReviewControls(row: HTMLElement) {
  return within(row).getByText("Auto-review new PRs").parentElement!;
}

async function selectAutoReviewMode(row: HTMLElement, option: RegExp) {
  const user = userEvent.setup();
  await user.click(within(autoReviewControls(row)).getByRole("combobox"));
  await user.click(await screen.findByRole("option", { name: option }));
}

beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

beforeEach(() => {
  search = "";
  modelState.providerConnections = undefined;
  modelState.accounts = [];
  fetchMock.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  mutateMock.mockReset();
  useSWRMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GitHubIntegrationSettings", () => {
  it("retains a failed repository addition for retry and clears it after success", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null, availableRepos: [repo("Group/Subgroup/Repository")] });
    fetchMock
      .mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Try again" }) })
      .mockResolvedValueOnce(okJson({}));
    render(<GitHubIntegrationSettings />);

    const picker = screen.getByRole("combobox", { name: "Select a repository" });
    const add = screen.getByRole("button", { name: "Add Override" });
    expect(add).toBeDisabled();
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "Group/Subgroup/Repository" }));
    await user.click(add);

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Try again"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github/repos/group%2Fsubgroup/repository",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ settings: {} }) })
    );
    expect(picker).toHaveTextContent("Group/Subgroup/Repository");
    expect(add).toBeEnabled();
    expect(mutateMock).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();

    await user.click(add);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Override added."));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mutateMock).toHaveBeenCalledWith("/api/integration-settings/github/repos");
    expect(picker).toHaveTextContent("Select a repository...");
    expect(add).toBeDisabled();
  });

  it("marks global auto-review deprecated with an accessible team-owned template replacement", () => {
    setupSWR({ global: null });

    render(<GitHubIntegrationSettings />);

    const toggle = screen.getByRole("switch", { name: /auto-review new prs/i });
    const label = toggle.closest("label")!;
    expect(label).toHaveAttribute("for", toggle.id);
    expect(within(label).getByText("Deprecated")).toBeInTheDocument();
    expect(within(label).queryByRole("link")).not.toBeInTheDocument();
    expect(toggle).toHaveAccessibleDescription(/team-owned automation/);
    expect(toggle).toHaveAccessibleDescription(/workspace-owned sessions/);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("link", { name: "Review new PRs" })).toHaveAttribute(
      "href",
      "/automations/new?template=review-new-prs&requireTeam=true"
    );
  });

  it("preserves the current team scope in both replacement links", () => {
    search = "teamId=team_engineering";
    setupSWR({
      global: null,
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });

    render(<GitHubIntegrationSettings />);

    const links = screen.getAllByRole("link", { name: "Review new PRs" });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute(
        "href",
        "/automations/new?template=review-new-prs&teamId=team_engineering&requireTeam=true"
      );
    }
  });

  it.each([undefined, false, true])(
    "shows the deprecation notice and template for repo auto-review=%s without changing controls",
    (autoReviewOnOpen) => {
      setupSWR({
        global: { defaults: { autoReviewOnOpen: true } },
        repos: [{ repo: "acme/web", settings: { autoReviewOnOpen } }],
        availableRepos: [repo("acme/web")],
      });

      render(<GitHubIntegrationSettings />);

      const controls = autoReviewControls(repoOverrideRow("acme/web"));
      expect(within(controls).getByText("Deprecated")).toBeInTheDocument();
      expect(within(controls).getByRole("link", { name: "Review new PRs" })).toHaveAttribute(
        "href",
        "/automations/new?template=review-new-prs&requireTeam=true"
      );
      expect(within(controls).getByRole("combobox")).toHaveAccessibleDescription(
        /team-owned automation/
      );
      if (autoReviewOnOpen === undefined) {
        expect(within(controls).queryByRole("switch")).not.toBeInTheDocument();
        expect(within(controls).getByRole("combobox")).toHaveTextContent("Use global default");
      } else {
        const toggle = within(controls).getByRole("switch", {
          name: autoReviewOnOpen ? "Enabled" : "Disabled",
        });
        expect(toggle.closest("label")).not.toBeNull();
        expect(toggle).toHaveAttribute("aria-checked", String(autoReviewOnOpen));
        expect(toggle).toHaveAccessibleDescription(/workspace-owned sessions/);
      }
    }
  );

  it("starts integration content at heading level two", () => {
    setupSWR({ global: null });

    render(<GitHubIntegrationSettings />);

    expect(screen.getByRole("heading", { name: "GitHub Bot", level: 2 })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Connection", level: 3 })).toBeInTheDocument();
  });

  it("offers the GitHub App configuration check under the Connection heading", () => {
    setupSWR({ global: null });

    render(<GitHubIntegrationSettings />);

    expect(screen.queryByRole("heading", { name: "App configuration" })).not.toBeInTheDocument();
    const connection = screen.getByRole("heading", { name: "Connection", level: 3 }).parentElement!;
    expect(
      within(connection).getByRole("button", { name: "Check App configuration" })
    ).toBeEnabled();
  });

  it("saves the selected repository allowlist", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null, availableRepos: [repo("Group/Subgroup/Repository")] });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    await user.click(screen.getByRole("radio", { name: /Selected repositories/ }));
    await user.click(screen.getByRole("checkbox", { name: "Group/Subgroup/Repository" }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            defaults: { autoReviewOnOpen: true },
            enabledRepos: ["group/subgroup/repository"],
          },
        }),
      })
    );
  });

  it("saves additional trigger users on top of write access", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(screen.getByRole("radio", { name: /All users with write access/ })).toBeChecked();
    await user.type(
      screen.getByRole("textbox", { name: "Additional trigger user" }),
      // `[[` types a literal "[" (a single "[" starts a key descriptor).
      "My-App[[bot]{Enter}"
    );
    expect(screen.getByText("my-app[bot]")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            defaults: { autoReviewOnOpen: true, additionalTriggerUsers: ["my-app[bot]"] },
          },
        }),
      })
    );
  });

  it("does not save additional trigger users with an explicit allowlist", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true, additionalTriggerUsers: ["my-app[bot]"] } },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    await user.click(screen.getByRole("radio", { name: /Only specific users/ }));
    await user.type(screen.getByRole("textbox", { name: "Allowed trigger user" }), "alice{Enter}");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        body: JSON.stringify({
          settings: { defaults: { autoReviewOnOpen: true, allowedTriggerUsers: ["alice"] } },
        }),
      })
    );
  });

  it("renders the default-off Autofix block and persists one complete global policy", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(screen.getByRole("switch", { name: "Enable Autofix" })).toHaveAttribute(
      "aria-checked",
      "false"
    );
    expect(screen.getByRole("switch", { name: "Submitted reviews" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(
      screen.getByText(/reviews from the configured Open Inspect App, regardless of workflow/i)
    ).toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "Enable Autofix" }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            defaults: {
              autoReviewOnOpen: true,
              autofix: {
                enabled: true,
                reviewsEnabled: true,
                prCommentsEnabled: true,
                openInspectReviewsEnabled: true,
                allowedReviewBots: [],
                maxAttemptsPerPrPer24Hours: 30,
              },
            },
          },
        }),
      })
    );
  });

  it("accepts more than one exact review-bot username", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    const input = screen.getByRole("textbox", { name: "Exact third-party review bots" });
    fireEvent.change(input, { target: { value: "coderabbitai[bot], renovate[bot]" } });
    expect(input).toHaveValue("coderabbitai[bot], renovate[bot]");
    expect(screen.getByText(/bot-authored feedback is untrusted input/i)).toBeInTheDocument();

    const attemptLimit = screen.getByRole("spinbutton", {
      name: "Attempts per PR per 24 hours",
    });
    await user.clear(attemptLimit);
    expect(attemptLimit).toHaveValue(null);
    await user.type(attemptLimit, "75");
    expect(attemptLimit).toHaveValue(75);
    expect(
      screen.getByText(/higher or unlimited attempts increase autonomous work/i)
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        body: expect.stringContaining(
          '"allowedReviewBots":["coderabbitai[bot]","renovate[bot]"],"maxAttemptsPerPrPer24Hours":75'
        ),
      })
    );
  });

  it("explains which exact login to enter for known review bots", () => {
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });

    render(<GitHubIntegrationSettings />);

    expect(screen.getByText(/including the/i)).toHaveTextContent(/\[bot\] suffix/);
    expect(screen.getByText(/matching ignores case/i)).toBeInTheDocument();
    for (const bot of GITHUB_AUTOFIX_KNOWN_REVIEW_BOTS) {
      expect(screen.getByText(bot.login)).toBeInTheDocument();
    }
    expect(screen.getByText("copilot-pull-request-reviewer[bot]")).toBeInTheDocument();
    expect(
      screen.getByText("gh api repos/OWNER/REPO/pulls/N/reviews --jq '.[].user.login'")
    ).toBeInTheDocument();
  });

  it("adds a suggested review bot login once and persists it", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    const input = screen.getByRole("textbox", { name: "Exact third-party review bots" });
    fireEvent.change(input, { target: { value: "renovate[bot]" } });
    const copilot = screen.getByRole("button", {
      name: "Add GitHub Copilot code review (copilot-pull-request-reviewer[bot])",
    });
    await user.click(copilot);

    expect(input).toHaveValue("renovate[bot], copilot-pull-request-reviewer[bot]");
    expect(copilot).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        body: expect.stringContaining(
          '"allowedReviewBots":["renovate[bot]","copilot-pull-request-reviewer[bot]"]'
        ),
      })
    );
  });

  it("persists an explicit unlimited Autofix attempt policy", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    await user.click(screen.getByRole("checkbox", { name: "No Autofix attempt limit" }));
    expect(screen.getByRole("spinbutton", { name: "Attempts per PR per 24 hours" })).toBeDisabled();
    expect(screen.getByText(/unlimited attempts increase autonomous work/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        body: expect.stringContaining('"maxAttemptsPerPrPer24Hours":null'),
      })
    );
  });

  it("renders and preserves global model and reasoning defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          model: "anthropic/claude-sonnet-4-6",
          reasoningEffort: "high",
          autofix: { enabled: true, reviewsEnabled: false },
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(screen.getByText("Default model")).toBeInTheDocument();
    expect(screen.getByText("Default reasoning effort")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.getByRole("combobox", { name: "Default reasoning effort" })).toHaveTextContent(
      "high"
    );

    await user.click(screen.getByRole("switch", { name: /auto-review new prs/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            defaults: {
              autoReviewOnOpen: false,
              model: "anthropic/claude-sonnet-4-6",
              reasoningEffort: "high",
              autofix: {
                ...GITHUB_AUTOFIX_DEFAULTS,
                enabled: true,
                reviewsEnabled: false,
              },
            },
          },
        }),
      })
    );
  });

  it("keeps a saved default model whose provider is not connected and says so", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [{ id: "openai", apiKey: true, subscription: false }];
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true, model: "anthropic/claude-sonnet-4-6" } },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(authProviderSelect()).toHaveTextContent("Anthropic · Not connected");
    expect(screen.getByText(/Anthropic not connected: .* needs it\./)).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Settings › Model Providers" })[0]).toHaveAttribute(
      "href",
      "/settings?tab=model-providers"
    );

    await user.click(authProviderSelect());
    expect(screen.getByRole("option", { name: "Not connected" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(
      within(screen.getByRole("group", { name: "OpenAI" })).getByRole("option")
    ).toHaveTextContent("API key");
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("switch", { name: /auto-review new prs/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults.model).toBe("anthropic/claude-sonnet-4-6");
  });

  it("Claude subscription only: OpenCode cannot use it, choosing it moves to the Claude harness", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [{ id: "anthropic", apiKey: false, subscription: true }];
    modelState.accounts = [providerAccount("anthropic", CLAUDE_ACCOUNT_ID, "Claude")];
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true, model: "anthropic/claude-sonnet-4-6" } },
    });

    render(<GitHubIntegrationSettings />);

    // OpenCode reaches Anthropic only by API key: the saved model is kept but flagged.
    expect(authProviderSelect()).toHaveTextContent("Anthropic · Not connected");
    expect(screen.getByRole("status")).toHaveTextContent(
      /OpenCode cannot use the connected Anthropic subscription: .* needs an API key for Anthropic/
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "OpenCode cannot use the connected Anthropic subscription: it needs an API key."
    );

    await chooseConnection(user, { provider: "Anthropic", option: "Claude" });

    expect(screen.queryByText(/cannot use the connected Anthropic subscription/)).toBeNull();
    expect(screen.getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "Claude Agent"
    );
    await user.click(screen.getByRole("combobox", { name: "Default model" }));
    expect(await screen.findByRole("option", { name: "Claude Sonnet 4.6" })).toBeInTheDocument();
  });

  it("says to enable a model, not connect a provider, when the harness runs no enabled model", () => {
    modelState.providerConnections = [{ id: "openai", apiKey: true, subscription: false }];
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          harness: "claude",
          model: "anthropic/claude-sonnet-4-6",
        },
      },
    });
    enabledModelOptions.splice(0, 1);
    try {
      render(<GitHubIntegrationSettings />);
      expect(screen.getByText(/No enabled models can run on Claude Agent\./)).toBeInTheDocument();
      expect(screen.queryByText(/has a connected provider/)).toBeNull();
    } finally {
      enabledModelOptions.unshift({
        category: "Anthropic",
        models: [{ id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      });
    }
  });

  it("drops a pin the new global harness does not run when saving", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          model: "anthropic/claude-sonnet-4-6",
          providerSelections: {
            openai: { mode: "provider_account", accountId: CHATGPT_ACCOUNT_ID },
            anthropic: { mode: "api_key" },
          },
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    await user.click(screen.getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "Claude Agent" }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    // Claude Agent does not run OpenAI, so its pin is not saved.
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults.harness).toBe("claude");
    expect(body.settings.defaults.providerSelections).toEqual({ anthropic: { mode: "api_key" } });
  });

  it("saves a subscription connection as a global provider pin", async () => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("openai", CHATGPT_ACCOUNT_ID, "Team ChatGPT")];
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(authProviderSelect()).toHaveTextContent("System default");
    expect(screen.queryByRole("combobox", { name: "Agent harness" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Default model" })).toBeNull();

    await chooseConnection(user, { provider: "OpenAI", option: "ChatGPT" });
    expect(authProviderSelect()).toHaveTextContent("OpenAI · ChatGPT");
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent("GPT 5.4");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults).toEqual({
      autoReviewOnOpen: true,
      model: "openai/gpt-5.4",
      providerSelections: { openai: { mode: "provider_account", accountId: CHATGPT_ACCOUNT_ID } },
    });
  });

  it("offers only the harnesses a subscription can use and drops its pin for an API key", async () => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("anthropic", CLAUDE_ACCOUNT_ID, "Claude")];
    setupSWR({ global: { defaults: { autoReviewOnOpen: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    await chooseConnection(user, { provider: "Anthropic", option: "Claude" });
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    expect(harness).toHaveTextContent("Claude Agent");
    expect(await optionNames(user, harness)).toEqual(["Claude Agent"]);
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings.defaults).toEqual({
      autoReviewOnOpen: true,
      model: "anthropic/claude-sonnet-4-6",
      harness: "claude",
      providerSelections: { anthropic: { mode: "provider_account", accountId: CLAUDE_ACCOUNT_ID } },
    });

    await chooseConnection(user, { provider: "Anthropic", option: /^API key/ });
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Claude Agent"]);
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).settings.defaults).toEqual({
      autoReviewOnOpen: true,
      model: "anthropic/claude-sonnet-4-6",
      harness: "claude",
    });
  });

  it("limits the harnesses and models to the chosen provider", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });

    render(<GitHubIntegrationSettings />);

    await chooseConnection(user, { provider: "Anthropic", option: /^Default connection/ });
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    const model = screen.getByRole("combobox", { name: "Default model" });
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Claude Agent"]);
    expect(await optionNames(user, model)).toEqual(["Claude Sonnet 4.6"]);

    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: "Claude Agent" }));
    expect(harness).toHaveTextContent("Claude Agent");

    await chooseConnection(user, { provider: "OpenAI", option: /^Default connection/ });
    expect(harness).toHaveTextContent("OpenCode");
    expect(model).toHaveTextContent("GPT 5.4");
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Codex"]);
    expect(await optionNames(user, model)).toEqual(["GPT 5.4", "GPT 5.6 Sol"]);
  }, 20000);

  it("clears global model defaults without resetting unrelated settings", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: false,
          model: "anthropic/claude-sonnet-4-6",
          reasoningEffort: "high",
          codeReviewInstructions: "Focus on security.",
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    await user.click(screen.getByRole("combobox", { name: "Default reasoning effort" }));
    await user.click(await screen.findByRole("option", { name: "Use model default" }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            defaults: {
              autoReviewOnOpen: false,
              model: "anthropic/claude-sonnet-4-6",
              codeReviewInstructions: "Focus on security.",
            },
          },
        }),
      })
    );

    await chooseConnection(user, { unset: "System default" });
    expect(screen.queryByRole("combobox", { name: "Default model" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            defaults: {
              autoReviewOnOpen: false,
              codeReviewInstructions: "Focus on security.",
            },
          },
        }),
      })
    );
  });

  it("clears the harness, model, effort and pins when the system default is chosen", async () => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("openai", CHATGPT_ACCOUNT_ID, "Team ChatGPT")];
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          harness: "codex",
          model: "openai/gpt-5.6-sol",
          reasoningEffort: "max",
          providerSelections: {
            openai: { mode: "provider_account", accountId: CHATGPT_ACCOUNT_ID },
          },
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(authProviderSelect()).toHaveTextContent("OpenAI · ChatGPT");
    expect(screen.getByRole("combobox", { name: "Agent harness" })).toHaveTextContent("Codex");
    await chooseConnection(user, { unset: "System default" });
    expect(screen.queryByRole("combobox", { name: "Agent harness" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Default reasoning effort" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        body: JSON.stringify({ settings: { defaults: { autoReviewOnOpen: true } } }),
      })
    );
  });

  it("does not warn about a retired repo model's effort that launches drop", () => {
    const settings = { model: "deepseek/deepseek-v4-flash", reasoningEffort: "high" };
    setupSWR({
      repos: [{ repo: "acme/web", settings }],
      availableRepos: [repo("acme/web")],
    });

    render(<GitHubIntegrationSettings />);

    expect(repoOverrideRow("acme/web")).not.toHaveTextContent("will be refused");
  });

  it("saves other settings while the global and repo models are retired", async () => {
    const user = userEvent.setup();
    const retired = { model: "openai/gpt-5.3-codex", reasoningEffort: "high" };
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true, ...retired } },
      repos: [{ repo: "acme/web", settings: { ...retired, autoReviewOnOpen: true } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockImplementation(async () => okJson({}));

    render(<GitHubIntegrationSettings />);

    expect(authProviderSelect()).toHaveTextContent("OpenAI");
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(/5\.3/);
    expect(screen.getByRole("combobox", { name: "Default reasoning effort" })).toBeEnabled();

    await user.click(screen.getByRole("switch", { name: /auto-review new prs/i }));
    await user.click(screen.getAllByRole("button", { name: /^save$/i })[0]);
    const row = repoOverrideRow("acme/web");
    await user.click(within(autoReviewControls(row)).getByRole("switch"));
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    const [global, repository] = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body))
    );
    expect(global.settings.defaults).toMatchObject({ ...retired, autoReviewOnOpen: false });
    expect(repository.settings).toMatchObject({ ...retired, autoReviewOnOpen: false });
  });

  it("preserves sparse Autofix overrides when saving an unrelated repo setting", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: false,
          autofix: { maxAttemptsPerPrPer24Hours: null },
        },
      },
      repos: [{ repo: "acme/web", settings: { autofix: { enabled: true } } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    const row = repoOverrideRow("acme/web");
    await selectAutoReviewMode(row, /override for this repo/i);

    expect(within(autoReviewControls(row)).getByRole("switch")).toHaveAttribute(
      "aria-checked",
      "false"
    );

    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github/repos/acme/web",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: {
            autoReviewOnOpen: false,
            autofix: { enabled: true },
          },
        }),
      })
    );
  });

  it.each([false, true])(
    "repo auto-review override value %s renders and persists after mode changes",
    async (autoReviewOnOpen) => {
      const user = userEvent.setup();
      setupSWR({
        global: { defaults: { autoReviewOnOpen: !autoReviewOnOpen } },
        repos: [{ repo: "acme/web", settings: { autoReviewOnOpen } }],
        availableRepos: [repo("acme/web")],
      });
      fetchMock.mockResolvedValue(okJson({}));

      render(<GitHubIntegrationSettings />);

      const row = repoOverrideRow("acme/web");
      expect(
        within(autoReviewControls(row)).getByText(autoReviewOnOpen ? "Enabled" : "Disabled")
      ).toBeInTheDocument();
      expect(within(autoReviewControls(row)).getByRole("switch")).toHaveAttribute(
        "aria-checked",
        String(autoReviewOnOpen)
      );

      await selectAutoReviewMode(row, /use global default/i);
      await selectAutoReviewMode(row, /override for this repo/i);
      await user.click(within(row).getByRole("button", { name: /^save$/i }));

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/integration-settings/github/repos/acme/web",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ settings: { autoReviewOnOpen } }),
        })
      );
    }
  );

  it("moves the global harness and model with the provider, and Claude Agent keeps its model", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          model: "openai/gpt-5.4",
          reasoningEffort: "high",
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    // Claude Agent cannot run the saved OpenAI model, so it is not offered.
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Codex"]);

    await chooseConnection(user, { provider: "Anthropic", option: /^Default connection/ });
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.queryByText(/Choose a default model/)).toBeNull();
    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: "Claude Agent" }));
    expect(screen.getByRole("button", { name: /^save$/i })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults).toMatchObject({
      model: "anthropic/claude-sonnet-4-6",
      harness: "claude",
    });
    expect(body.settings.defaults.providerSelections).toBeUndefined();
  });

  it("offers Codex reasoning efforts for global defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-5.6-sol",
          reasoningEffort: "max",
        },
      },
    });

    render(<GitHubIntegrationSettings />);

    const reasoning = screen.getByRole("combobox", { name: "Default reasoning effort" });
    expect(reasoning).toHaveTextContent("max");
    await user.click(reasoning);
    expect(screen.getByRole("option", { name: "max" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "none" })).not.toBeInTheDocument();
  });

  it.each([undefined, "anthropic/claude-sonnet-4-6", "openai/gpt-5.4"])(
    "requires a repo model for a stored explicit Claude harness despite global model=%s",
    async (inheritedModel) => {
      const user = userEvent.setup();
      setupSWR({
        global: { defaults: { autoReviewOnOpen: true, model: inheritedModel } },
        repos: [{ repo: "acme/web", settings: { harness: "claude" } }],
        availableRepos: [repo("acme/web")],
      });
      fetchMock.mockResolvedValue(okJson({}));

      render(<GitHubIntegrationSettings />);

      const row = repoOverrideRow("acme/web");
      expect(authProviderSelect(row)).toHaveTextContent("Use global settings");
      expect(within(row).getByText(/requires a model at the same level/)).toBeInTheDocument();
      expect(within(row).getByRole("button", { name: /^save$/i })).toBeDisabled();
      await user.click(within(row).getByRole("button", { name: /^save$/i }));
      expect(fetchMock).not.toHaveBeenCalled();

      await chooseConnection(user, { provider: "Anthropic", option: /^Default connection/ }, row);
      expect(within(row).getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
        "Claude Agent"
      );
      expect(within(row).getByRole("combobox", { name: "Model" })).toHaveTextContent(
        "Claude Sonnet 4.6"
      );
      expect(within(row).queryByText(/requires a model at the same level/)).toBeNull();
      await user.click(within(row).getByRole("button", { name: /^save$/i }));

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/integration-settings/github/repos/acme/web",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({
            settings: {
              model: "anthropic/claude-sonnet-4-6",
              harness: "claude",
              providerSelections: {},
            },
          }),
        })
      );
    }
  );

  it("returns repo harness, model and effort overrides to the global Claude defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          harness: "claude",
          model: "anthropic/claude-sonnet-4-6",
        },
      },
      repos: [
        {
          repo: "acme/web",
          settings: {
            harness: "claude",
            model: "anthropic/claude-sonnet-4-6",
            reasoningEffort: "high",
          },
        },
      ],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    const row = repoOverrideRow("acme/web");
    expect(within(row).getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "Claude Agent"
    );
    await user.click(within(row).getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "Inherit (Claude Agent)" }));
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    // Inheriting the harness keeps the repo's own model and effort.
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toEqual({
      model: "anthropic/claude-sonnet-4-6",
      reasoningEffort: "high",
    });

    // Using the global settings clears everything below the provider at once.
    await chooseConnection(user, { unset: "Use global settings" }, row);
    expect(within(row).queryByRole("combobox", { name: "Model" })).toBeNull();
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    // Sparse save: no harness key means the repo inherits the global one.
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/integration-settings/github/repos/acme/web",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ settings: {} }),
      })
    );
  }, 20000);

  it("shows the stored repo connection and stops overriding when global settings are chosen", async () => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("openai", CHATGPT_ACCOUNT_ID, "Team ChatGPT")];
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true } },
      repos: [
        {
          repo: "acme/web",
          settings: {
            model: "openai/gpt-5.4",
            providerSelections: {
              openai: { mode: "provider_account", accountId: CHATGPT_ACCOUNT_ID },
            },
          },
        },
      ],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");

    expect(authProviderSelect(row)).toHaveTextContent("OpenAI · ChatGPT");
    await chooseConnection(user, { unset: "Use global settings" }, row);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toEqual({});
  });

  it("shows the connection a repo model inherits from the global pins without saving it", async () => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("openai", CHATGPT_ACCOUNT_ID, "Team ChatGPT")];
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          model: "openai/gpt-5.4",
          providerSelections: {
            openai: { mode: "provider_account", accountId: CHATGPT_ACCOUNT_ID },
          },
        },
      },
      repos: [{ repo: "acme/web", settings: { model: "openai/gpt-5.4" } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");

    expect(authProviderSelect(row)).toHaveTextContent("OpenAI · ChatGPT");
    await selectAutoReviewMode(row, /override for this repo/i);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    const { settings } = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(settings).not.toHaveProperty("providerSelections");
  });

  it("resets sparse and empty repo overrides to the global settings", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          harness: "claude",
          model: "anthropic/claude-sonnet-4-6",
        },
      },
      repos: [
        { repo: "acme/web", settings: { harness: "opencode", reasoningEffort: "high" } },
        { repo: "acme/empty", settings: { providerSelections: {} } },
        { repo: "acme/none", settings: {} },
      ],
      availableRepos: [repo("acme/web"), repo("acme/empty"), repo("acme/none")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);

    expect(
      within(repoOverrideRow("acme/none")).queryByRole("button", {
        name: "Reset to global settings",
      })
    ).toBeNull();
    for (const [index, name] of ["acme/web", "acme/empty"].entries()) {
      const row = repoOverrideRow(name);
      await user.click(within(row).getByRole("button", { name: "Reset to global settings" }));
      expect(within(row).queryByRole("button", { name: "Reset to global settings" })).toBeNull();
      await user.click(within(row).getByRole("button", { name: /^save$/i }));
      expect(JSON.parse(fetchMock.mock.calls[index][1].body as string).settings).toEqual({});
    }
  });

  it.each([
    { name: "inherited credentials", auth: {} },
    {
      name: "a separately pinned credential",
      auth: {
        providerSelections: {
          openai: { mode: "provider_account" as const, accountId: CHATGPT_ACCOUNT_ID },
        },
      },
    },
  ])("edits and clears effort on an inherited model with $name", async ({ auth }) => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("openai", CHATGPT_ACCOUNT_ID, "Team ChatGPT")];
    setupSWR({
      global: { defaults: { model: "openai/gpt-5.6-sol" } },
      repos: [{ repo: "acme/web", settings: { reasoningEffort: "high", ...auth } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockImplementation(async () => okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    const effort = within(row).getByRole("combobox", { name: "Reasoning effort" });
    expect(effort).toHaveTextContent("high");

    await user.click(effort);
    await user.click(await screen.findByRole("option", { name: "low" }));
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const sent = (call: number) =>
      JSON.parse(fetchMock.mock.calls[call][1].body as string).settings;
    expect(sent(0)).toEqual({ reasoningEffort: "low", ...auth });

    await user.click(effort);
    await user.click(await screen.findByRole("option", { name: "Use global effort" }));
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent(1)).toEqual(auth);
  });

  it("labels the repo effort reset as inheriting the global effort", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true } },
      repos: [{ repo: "acme/web", settings: { model: "anthropic/claude-sonnet-4-6" } }],
      availableRepos: [repo("acme/web")],
    });
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    await user.click(within(row).getByRole("combobox", { name: "Reasoning effort" }));
    expect(await screen.findByRole("option", { name: "Use global effort" })).toBeInTheDocument();
  });

  it("saves a repo subscription connection as an override with its pin", async () => {
    const user = userEvent.setup();
    modelState.accounts = [providerAccount("openai", CHATGPT_ACCOUNT_ID, "Team ChatGPT")];
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true } },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");

    await chooseConnection(user, { provider: "OpenAI", option: "ChatGPT" }, row);
    // The inherited harness can use the connection, so it stays inherited.
    expect(within(row).getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "Inherit (OpenCode)"
    );
    expect(within(row).getByRole("combobox", { name: "Model" })).toHaveTextContent("GPT 5.4");
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toEqual({
      model: "openai/gpt-5.4",
      providerSelections: { openai: { mode: "provider_account", accountId: CHATGPT_ACCOUNT_ID } },
    });
  });

  it("sends repo selections only when overriding, including an explicit empty override", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true } },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    expect(authProviderSelect(row)).toHaveTextContent("Use global settings");

    // The provider's default connection overrides the global pins by following the default.
    await chooseConnection(user, { provider: "Anthropic", option: /^Default connection/ }, row);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toEqual({
      model: "anthropic/claude-sonnet-4-6",
      providerSelections: {},
    });

    await chooseConnection(user, { unset: "Use global settings" }, row);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).settings).toEqual({});
  });

  it("keeps a stored empty override and a legacy model-only override saving as they were", async () => {
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true } },
      repos: [
        { repo: "acme/empty", settings: { providerSelections: {} } },
        { repo: "acme/legacy", settings: { model: "anthropic/claude-sonnet-4-6" } },
      ],
      availableRepos: [repo("acme/empty"), repo("acme/legacy")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    const user = userEvent.setup();
    render(<GitHubIntegrationSettings />);

    const empty = repoOverrideRow("acme/empty");
    await selectAutoReviewMode(empty, /override for this repo/i);
    await user.click(within(empty).getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toEqual({
      autoReviewOnOpen: true,
      providerSelections: {},
    });

    const legacy = repoOverrideRow("acme/legacy");
    await selectAutoReviewMode(legacy, /override for this repo/i);
    await user.click(within(legacy).getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).settings).toEqual({
      model: "anthropic/claude-sonnet-4-6",
      autoReviewOnOpen: true,
    });
  });

  it("drops a repo pin for a provider the effective harness does not run", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { autoReviewOnOpen: true, harness: "claude" } },
      repos: [
        {
          repo: "acme/web",
          settings: {
            providerSelections: { openai: { mode: "api_key" }, anthropic: { mode: "api_key" } },
          },
        },
      ],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    await selectAutoReviewMode(row, /override for this repo/i);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toMatchObject({
      providerSelections: { anthropic: { mode: "api_key" } },
    });
  });

  it("keeps the inherited global harness for a provider it runs and sets one otherwise", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          autoReviewOnOpen: true,
          harness: "claude",
          model: "anthropic/claude-sonnet-4-6",
        },
      },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<GitHubIntegrationSettings />);

    const row = repoOverrideRow("acme/web");
    await chooseConnection(user, { provider: "Anthropic", option: /^Default connection/ }, row);
    const harness = within(row).getByRole("combobox", { name: "Agent harness" });
    expect(harness).toHaveTextContent("Inherit (Claude Agent)");
    expect(await optionNames(user, within(row).getByRole("combobox", { name: "Model" }))).toEqual([
      "Claude Sonnet 4.6",
    ]);

    // Claude Agent does not run OpenAI: the repo gets its own harness.
    await chooseConnection(user, { provider: "OpenAI", option: /^Default connection/ }, row);
    expect(harness).toHaveTextContent("OpenCode");
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Codex"]);
    expect(await optionNames(user, within(row).getByRole("combobox", { name: "Model" }))).toEqual([
      "GPT 5.4",
      "GPT 5.6 Sol",
    ]);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings).toEqual({
      model: "openai/gpt-5.4",
      harness: "opencode",
      providerSelections: {},
    });
  }, 20000);

  it.each([
    { globalModel: "anthropic/claude-sonnet-4-6", repoModel: undefined, warns: false },
    { globalModel: undefined, repoModel: undefined, warns: false },
    { globalModel: "openai/gpt-5", repoModel: undefined, warns: false },
    { globalModel: "openai/gpt-5.4", repoModel: undefined, warns: true },
    { globalModel: "anthropic/claude-sonnet-4-6", repoModel: "openai/gpt-5.4", warns: true },
  ])("warns without blocking sparse saves: %j", async (selection) => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { harness: "claude", model: selection.globalModel } },
      repos: [{ repo: "acme/web", settings: { model: selection.repoModel } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    expect(within(row).queryByText(/requires a model at the same level/)).not.toBeInTheDocument();
    expect(within(row).queryByText(/fall back|deployment default/)).not.toBeInTheDocument();
    const warning = within(row).queryByText(/Sessions using this default model will be refused/);
    if (selection.warns) {
      expect(warning).toHaveTextContent("cannot run on the Claude Agent harness");
    } else {
      expect(warning).not.toBeInTheDocument();
    }
    await selectAutoReviewMode(row, /override for this repo/i);
    expect(within(row).getByRole("button", { name: /^save$/i })).toBeEnabled();
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github/repos/acme/web",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({
          settings: { model: selection.repoModel, autoReviewOnOpen: true },
        }),
      })
    );
  });

  it("updates the non-blocking warning when the global harness changes", async () => {
    setupSWR({
      global: { defaults: { model: "anthropic/claude-sonnet-4-6" } },
      repos: [{ repo: "acme/web", settings: { model: "openai/gpt-5.4" } }],
    });
    const { rerender } = render(<GitHubIntegrationSettings />);
    expect(screen.queryByText(/Sessions using this default model will be refused/)).toBeNull();

    setupSWR({
      global: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      repos: [{ repo: "acme/web", settings: { model: "openai/gpt-5.4" } }],
    });
    rerender(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    expect(
      within(row).getByText(/Sessions using this default model will be refused/)
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(row).getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "OpenCode" }));
    expect(within(row).queryByText(/Sessions using this default model will be refused/)).toBeNull();
    expect(within(row).getByRole("button", { name: /^save$/i })).toBeEnabled();
  });

  it("keeps a sparse effort visible when the inherited harness makes it incompatible", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { model: "openai/gpt-5.6-sol" } },
      repos: [
        {
          repo: "acme/web",
          settings: { model: "openai/gpt-5.6-sol", reasoningEffort: "none" },
        },
      ],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    const view = render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    const reasoning = within(row).getByRole("combobox", { name: "Reasoning effort" });
    expect(reasoning).toHaveTextContent("none");
    expect(within(row).queryByText(/Sessions using this default model will be refused/)).toBeNull();

    setupSWR({
      global: { defaults: { harness: "codex", model: "openai/gpt-5.6-sol" } },
      repos: [
        {
          repo: "acme/web",
          settings: { model: "openai/gpt-5.6-sol", reasoningEffort: "none" },
        },
      ],
      availableRepos: [repo("acme/web")],
    });
    view.rerender(<GitHubIntegrationSettings />);

    expect(
      within(row).getByText(/Sessions using this default model will be refused/)
    ).toHaveTextContent(
      'Reasoning effort "none" cannot run on openai/gpt-5.6-sol with the Codex harness.'
    );

    await selectAutoReviewMode(row, /override for this repo/i);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github/repos/acme/web",
      expect.objectContaining({
        body: JSON.stringify({
          settings: {
            model: "openai/gpt-5.6-sol",
            reasoningEffort: "none",
            autoReviewOnOpen: true,
          },
        }),
      })
    );
  });

  it("clears the model, effort and harness when global settings are chosen", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      repos: [
        {
          repo: "acme/web",
          settings: { harness: "opencode", model: "openai/gpt-5.4", reasoningEffort: "high" },
        },
      ],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    const row = repoOverrideRow("acme/web");
    expect(authProviderSelect(row)).toHaveTextContent("OpenAI · Default connection");
    await chooseConnection(user, { unset: "Use global settings" }, row);
    expect(within(row).queryByRole("combobox", { name: "Agent harness" })).toBeNull();
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github/repos/acme/web",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ settings: {} }) })
    );
    expect(
      within(row).queryByText(/cannot run on the Claude Agent harness/)
    ).not.toBeInTheDocument();
  });

  it("requires a model for saved global Claude settings without imposing it on an inherited repo", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { harness: "claude" } },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    expect(
      screen.getAllByText(
        /Choose an authentication provider, then a default model Claude Agent can run/
      )
    ).toHaveLength(1);
    expect(authProviderSelect()).toHaveTextContent("System default");
    await user.click(screen.getByRole("switch", { name: /auto-review new prs/i }));
    expect(screen.getAllByRole("button", { name: /^save$/i })[0]).toBeDisabled();
    expect(screen.queryByText(/deployment default|fall back|Sessions will run on/)).toBeNull();

    await chooseConnection(user, { provider: "Anthropic", option: /^Default connection/ });
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.queryByText(/Choose an authentication provider, then/)).toBeNull();
    await user.click(screen.getAllByRole("button", { name: /^save$/i })[0]);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).settings.defaults).toMatchObject({
      harness: "claude",
      model: "anthropic/claude-sonnet-4-6",
    });
  });

  it.each([undefined, "openai/gpt-5.4", "anthropic/unknown-model"])(
    "blocks a missing, incompatible, or impossible stored explicit model at both levels: %s",
    async (model) => {
      const user = userEvent.setup();
      setupSWR({
        global: { defaults: { harness: "claude", model } },
        repos: [{ repo: "acme/web", settings: { harness: "claude", model } }],
        availableRepos: [repo("acme/web")],
      });
      render(<GitHubIntegrationSettings />);
      await user.click(screen.getByRole("switch", { name: /auto-review new prs/i }));
      const row = repoOverrideRow("acme/web");
      await selectAutoReviewMode(row, /override for this repo/i);
      for (const save of screen.getAllByRole("button", { name: /^save$/i })) {
        expect(save).toBeDisabled();
        await user.click(save);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("keeps global system defaults and a legacy harness-only repo override", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      repos: [{ repo: "acme/web", settings: { harness: "opencode" } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<GitHubIntegrationSettings />);
    await chooseConnection(user, { unset: "System default" });
    await user.click(screen.getAllByRole("button", { name: /^save$/i })[0]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/github",
      expect.objectContaining({
        body: JSON.stringify({ settings: { defaults: { autoReviewOnOpen: true } } }),
      })
    );

    const row = repoOverrideRow("acme/web");
    expect(authProviderSelect(row)).toHaveTextContent("Use global settings");
    await selectAutoReviewMode(row, /override for this repo/i);
    await user.click(within(row).getByRole("button", { name: /^save$/i }));
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/integration-settings/github/repos/acme/web",
      expect.objectContaining({
        body: JSON.stringify({ settings: { harness: "opencode", autoReviewOnOpen: true } }),
      })
    );
  });
});
