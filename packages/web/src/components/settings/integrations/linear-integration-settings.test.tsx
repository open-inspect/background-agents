// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IntegrationConfigurationStatus,
  LinearBotSettings,
  LinearGlobalConfig,
} from "@open-inspect/shared/types/integrations";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import type { ModelCategory } from "@open-inspect/shared/models";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import type { EnrichedRepository } from "@open-inspect/shared/types/repository-catalog";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { LinearIntegrationSettings } from "./linear-integration-settings";

expect.extend(matchers);

const {
  authorization,
  modelState,
  connectionState,
  modelOptions,
  useSWRMock,
  mutateMock,
  toastSuccess,
  toastError,
} = vi.hoisted(() => ({
  authorization: { canManageGlobal: true },
  modelState: { providerConnections: undefined as ProviderConnection[] | undefined },
  connectionState: { accounts: [] as ModelProviderAccount[] },
  modelOptions: [
    {
      category: "Anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6", description: "" }],
    },
    {
      category: "OpenAI",
      models: [
        { id: "openai/gpt-6-sol", name: "GPT 6 Sol", description: "" },
        { id: "openai/gpt-5.6-sol", name: "GPT 5.6 Sol", description: "" },
      ],
    },
  ] satisfies ModelCategory[],
  useSWRMock: vi.fn(),
  mutateMock: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      permission !== "integrations.manage" || authorization.canManageGlobal,
  }),
}));
vi.mock("@/hooks/use-enabled-models", () => ({
  useEnabledModels: () => ({
    enabledModelOptions: modelOptions,
    providerConnections: modelState.providerConnections,
  }),
}));
vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({
    accounts: connectionState.accounts,
    defaults: [],
    defaultsKnown: true,
    loading: false,
  }),
}));
vi.mock("@/hooks/use-model-providers", () => ({
  useModelProviders: () => ({ providers: [], loading: false }),
}));

vi.mock("@/lib/browser-api-fetch", () => ({ browserApiFetch: vi.fn() }));
vi.mock("swr", () => ({ default: useSWRMock, mutate: mutateMock }));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));

const globalKey = "/api/integration-settings/linear";
const repoKey = "/api/integration-settings/linear/repos";

/** The cache value a `mutate(key, updater)` call seeds, applied to the current SWR data. */
function seeded(key: string, update: unknown) {
  const current = (useSWRMock.getMockImplementation()?.(key) as { data?: unknown } | undefined)
    ?.data;
  return (typeof update === "function" ? update(current) : update) as {
    settings: LinearGlobalConfig | null;
    status?: IntegrationConfigurationStatus;
  };
}

/** What the latest global-settings `mutate` call seeded, or undefined before one. */
function lastSeeded(key: string) {
  const call = mutateMock.mock.calls.filter(([calledKey]) => calledKey === key).at(-1);
  return call && seeded(call[0] as string, call[1]);
}

/** The classification model setupSWR adds to saved global settings unless told otherwise. */
const CLASSIFIER_MODEL = "anthropic/claude-haiku-4-5";

function withClassifier(
  settings: LinearGlobalConfig | null,
  classificationModel: string | null = CLASSIFIER_MODEL
): LinearGlobalConfig | null {
  if (!settings || !classificationModel || settings.defaults?.classificationModel) return settings;
  return { ...settings, defaults: { classificationModel, ...settings.defaults } };
}

function getClassificationModelPicker() {
  return screen.getByRole("combobox", { name: /^Classification model / });
}

async function chooseClassificationModel(
  user: ReturnType<typeof userEvent.setup>,
  name = "Claude Haiku 4.5"
) {
  await user.click(getClassificationModelPicker());
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await user.click(
    await within(await screen.findByRole("listbox")).findByRole("option", {
      name: new RegExp(`^${escaped}`),
    })
  );
}

function setupSWR(opts: {
  settings?: LinearGlobalConfig | null;
  /** Added to non-null global defaults; null leaves them without one (a pre-upgrade row). */
  classificationModel?: string | null;
  status?: IntegrationConfigurationStatus;
  overrides?: { repo: string; settings: LinearBotSettings }[];
  availableRepos?: EnrichedRepository[];
}) {
  useSWRMock.mockImplementation((key: string) => {
    if (key === globalKey) {
      return {
        data:
          opts.settings === undefined
            ? undefined
            : {
                settings: withClassifier(opts.settings, opts.classificationModel),
                status: opts.status,
              },
        isLoading: false,
      };
    }
    if (key === repoKey) {
      return { data: { repos: opts.overrides ?? [] }, isLoading: false };
    }
    return { data: { repos: opts.availableRepos ?? [] }, isLoading: false };
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  authorization.canManageGlobal = true;
  modelState.providerConnections = undefined;
  connectionState.accounts = [];
});
afterEach(cleanup);

describe("LinearIntegrationSettings repository overrides", () => {
  it("retains a failed repository addition for retry and clears it after success", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: null,
      availableRepos: [
        {
          id: 1,
          owner: "Group/Subgroup",
          name: "Repository",
          fullName: "Group/Subgroup/Repository",
          description: null,
          private: false,
          archived: false,
          defaultBranch: "main",
        },
      ],
    });
    vi.mocked(browserApiFetch)
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce(new Response("{}"));
    render(<LinearIntegrationSettings />);

    const picker = screen.getByRole("combobox", { name: "Select a repository" });
    const add = screen.getByRole("button", { name: "Add Override" });
    expect(add).toBeDisabled();
    await user.click(picker);
    await user.click(screen.getByRole("option", { name: "Group/Subgroup/Repository" }));
    await user.click(add);

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Failed to add override"));
    expect(browserApiFetch).toHaveBeenCalledWith(
      `${repoKey}/group%2Fsubgroup/repository`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ settings: {} }) })
    );
    expect(picker).toHaveTextContent("Group/Subgroup/Repository");
    expect(add).toBeEnabled();
    expect(mutateMock).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();

    await user.click(add);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Override added."));
    expect(browserApiFetch).toHaveBeenCalledTimes(2);
    expect(mutateMock).toHaveBeenCalledWith(repoKey);
    expect(picker).toHaveTextContent("Select a repository...");
    expect(add).toBeDisabled();
  });
});

describe("LinearIntegrationSettings repository scope", () => {
  it("saves the selected repository allowlist", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: null,
      availableRepos: [
        {
          id: 1,
          owner: "Group/Subgroup",
          name: "Repository",
          fullName: "Group/Subgroup/Repository",
          description: null,
          private: false,
          archived: false,
          defaultBranch: "main",
        },
      ],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));

    render(<LinearIntegrationSettings />);

    await chooseClassificationModel(user);
    await user.click(screen.getByRole("radio", { name: /Selected repositories/ }));
    await user.click(screen.getByRole("checkbox", { name: "Group/Subgroup/Repository" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const body = JSON.parse(String(vi.mocked(browserApiFetch).mock.calls[0][1]?.body));
    expect(body.settings.enabledRepos).toEqual(["group/subgroup/repository"]);
  });
});

describe("LinearIntegrationSettings unbound policy", () => {
  it("closes the open policy menu when permission is revoked without changing the value", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: null });
    const view = render(<LinearIntegrationSettings />);
    const policy = screen.getByRole("combobox", { name: "Unbound Linear teams" });
    await user.click(policy);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Reject requests until bound" })).toBeInTheDocument();

    authorization.canManageGlobal = false;
    view.rerender(<LinearIntegrationSettings />);
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(policy).toBeDisabled();
    expect(policy).toHaveAttribute("disabled");
    expect(policy).toHaveTextContent("Create workspace-level sessions");

    authorization.canManageGlobal = true;
    view.rerender(<LinearIntegrationSettings />);
    expect(policy).toBeEnabled();
    expect(policy).toHaveTextContent("Create workspace-level sessions");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(browserApiFetch).not.toHaveBeenCalled();
  });

  it.each([null, { defaults: {} }])("uses the shared default for unset policy: %j", (settings) => {
    setupSWR({ settings });
    render(<LinearIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Create workspace-level sessions"
    );
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveAttribute(
      "aria-describedby",
      "linear-unbound-channels-help"
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("hydrates a saved policy when settings arrive and resyncs clean revalidation", () => {
    setupSWR({});
    const view = render(<LinearIntegrationSettings />);
    setupSWR({ settings: { defaults: { unboundChannels: "reject" } } });
    view.rerender(<LinearIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Reject requests until bound"
    );
    setupSWR({ settings: null });
    view.rerender(<LinearIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Create workspace-level sessions"
    );
  });

  it("preserves dirty edits during revalidation and saves the policy in global defaults", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: null });
    const view = render(<LinearIntegrationSettings />);
    await chooseClassificationModel(user);
    const policy = screen.getByRole("combobox", { name: "Unbound Linear teams" });
    await user.click(policy);
    await user.click(await screen.findByRole("option", { name: "Reject requests until bound" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    setupSWR({ settings: { defaults: { unboundChannels: "workspace" } } });
    view.rerender(<LinearIntegrationSettings />);
    expect(policy).toHaveTextContent("Reject requests until bound");
    let finish!: (response: Response) => void;
    vi.mocked(browserApiFetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      })
    );
    mutateMock.mockImplementation((key: string, update: unknown) => {
      setupSWR({ settings: seeded(key, update).settings });
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(policy).toBeDisabled();
    expect(policy).toHaveAttribute("disabled");
    expect(screen.getByRole("textbox", { name: "Issue Session Instructions" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Allow user model preferences" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /All repositories/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();
    const saved = {
      settings: {
        defaults: {
          classificationModel: CLASSIFIER_MODEL,
          allowUserPreferenceOverride: true,
          allowLabelModelOverride: true,
          emitToolProgressActivities: true,
          unboundChannels: "reject",
        },
      },
    };
    expect(browserApiFetch).toHaveBeenCalledWith(globalKey, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(saved),
    });
    await act(async () => finish(Response.json({ ok: true })));
    await waitFor(() => expect(lastSeeded(globalKey)).toEqual(saved));
    view.rerender(<LinearIntegrationSettings />);
    expect(policy).toHaveTextContent("Reject requests until bound");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(toastSuccess).toHaveBeenCalledWith("Settings saved.");
  });

  it("deletes global settings on reset without a saved classification model", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: { defaults: { unboundChannels: "reject" } }, classificationModel: null });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));
    mutateMock.mockImplementation((key: string, update: unknown) => {
      setupSWR({ settings: seeded(key, update).settings });
    });
    const view = render(<LinearIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Reject requests until bound"
    );
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(lastSeeded(globalKey)).toEqual({ settings: null }));
    view.rerender(<LinearIntegrationSettings />);
    expect(browserApiFetch).toHaveBeenCalledWith(globalKey, { method: "DELETE" });
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Create workspace-level sessions"
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(toastSuccess).toHaveBeenCalledWith("Settings reset to defaults.");
  });

  it.each(["save", "reset"])("retains the policy if %s is refused", async (operation) => {
    const user = userEvent.setup();
    setupSWR({ settings: { defaults: { unboundChannels: "workspace" } } });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(
      Response.json({ error: "Forbidden" }, { status: 403 })
    );
    render(<LinearIntegrationSettings />);
    await user.click(screen.getByRole("combobox", { name: "Unbound Linear teams" }));
    await user.click(await screen.findByRole("option", { name: "Reject requests until bound" }));
    if (operation === "reset") {
      await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
      await user.click(screen.getByRole("button", { name: "Reset" }));
    } else {
      await user.click(screen.getByRole("button", { name: "Save" }));
    }
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Forbidden"));
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Reject requests until bound"
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(mutateMock).not.toHaveBeenCalled();
  });

  it("disables policy/save/reset without global integration-management permission", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: { defaults: { unboundChannels: "reject" } } });
    const view = render(<LinearIntegrationSettings />);
    await user.click(screen.getByRole("combobox", { name: "Unbound Linear teams" }));
    await user.click(
      await screen.findByRole("option", { name: "Create workspace-level sessions" })
    );
    authorization.canManageGlobal = false;
    view.rerender(<LinearIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveAttribute(
      "disabled"
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reset to defaults" })).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "Unbound Linear teams" }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(browserApiFetch).not.toHaveBeenCalled();
  });

  it("disables an open reset confirmation when global permission is revoked", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: { defaults: { unboundChannels: "reject" } } });
    const view = render(<LinearIntegrationSettings />);
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    authorization.canManageGlobal = false;
    view.rerender(<LinearIntegrationSettings />);
    expect(screen.getByRole("button", { name: "Reset" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(browserApiFetch).not.toHaveBeenCalled();
  });

  it("does not expose or serialize the global policy in repository overrides", async () => {
    setupSWR({
      settings: { defaults: { unboundChannels: "reject" } },
      overrides: [{ repo: "group/subgroup/web", settings: {} }],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = screen.getByText("group/subgroup/web").parentElement!;
    expect(within(row).queryByRole("combobox", { name: "Unbound Linear teams" })).toBeNull();
    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(browserApiFetch).toHaveBeenCalledWith(`${repoKey}/group%2Fsubgroup/web`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        settings: {
          allowUserPreferenceOverride: true,
          allowLabelModelOverride: true,
          emitToolProgressActivities: false,
        },
      }),
    });
  });
});

type User = ReturnType<typeof userEvent.setup>;

/** The global level's Authentication provider select (the repository rows' come after it). */
function globalAuthSelect() {
  return screen.getAllByRole("combobox", { name: "Authentication provider" })[0];
}

function repoRow(repo: string) {
  return screen.getByText(repo).parentElement!;
}

async function optionNames(user: User, trigger: HTMLElement) {
  await user.click(trigger);
  const names = screen.getAllByRole("option").map((option) => option.textContent);
  await user.keyboard("{Escape}");
  return names;
}

/** Picks a connection from the provider's group; by default the provider's default connection. */
async function chooseConnection(
  user: User,
  trigger: HTMLElement,
  provider: string,
  name: string | RegExp = /^Default connection/
) {
  await user.click(trigger);
  const group = await screen.findByRole("group", { name: provider });
  await user.click(within(group).getByRole("option", { name }));
}

function sentBody(call: number) {
  return JSON.parse(String(vi.mocked(browserApiFetch).mock.calls[call][1]?.body));
}

const ANTHROPIC_SUBSCRIPTION_ID = "a".repeat(32);
const OPENAI_SUBSCRIPTION_ID = "b".repeat(32);

function subscriptionAccount(
  provider: ModelProviderAccount["provider"],
  id: string
): ModelProviderAccount {
  return {
    id,
    provider,
    displayName: "Work",
    externalAccountId: null,
    status: "active",
    createdBy: null,
    updatedBy: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  };
}

describe("LinearIntegrationSettings authentication provider (global)", () => {
  it("shows only the System default until an authentication provider is chosen", () => {
    setupSWR({ settings: null });
    render(<LinearIntegrationSettings />);

    expect(globalAuthSelect()).toHaveTextContent("System default");
    expect(screen.queryByRole("combobox", { name: "Agent harness" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Default model" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "Default reasoning effort" })
    ).not.toBeInTheDocument();
  });

  it("choosing a connection sets the harness and model and offers only what it can run", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: null });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    await chooseClassificationModel(user);

    await chooseConnection(user, globalAuthSelect(), "OpenAI");
    expect(globalAuthSelect()).toHaveTextContent("OpenAI · Default connection");
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    const model = screen.getByRole("combobox", { name: "Default model" });
    expect(harness).toHaveTextContent("OpenCode");
    expect(model).toHaveTextContent(/GPT/);
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Codex"]);
    expect(await optionNames(user, model)).toEqual(["GPT 6 Sol", "GPT 5.6 Sol"]);

    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    expect(model).toHaveTextContent(/GPT/);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const { defaults } = sentBody(0).settings;
    expect(defaults).toMatchObject({ harness: "codex" });
    expect(defaults.model).toMatch(/^openai\//);
    // The default connection is followed, not pinned.
    expect(defaults).not.toHaveProperty("providerSelections");
  });

  it("limits harnesses and models to the connection's provider", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: null });
    render(<LinearIntegrationSettings />);

    await chooseConnection(user, globalAuthSelect(), "Anthropic");
    expect(
      await optionNames(user, screen.getByRole("combobox", { name: "Agent harness" }))
    ).toEqual(["OpenCode", "Claude Agent"]);
    expect(
      await optionNames(user, screen.getByRole("combobox", { name: "Default model" }))
    ).toEqual(["Claude Sonnet 4.6"]);
  });

  it("pins a subscription connection and offers only the harness that can use it", async () => {
    const user = userEvent.setup();
    connectionState.accounts = [subscriptionAccount("anthropic", ANTHROPIC_SUBSCRIPTION_ID)];
    setupSWR({ settings: null });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    await chooseClassificationModel(user);

    await chooseConnection(user, globalAuthSelect(), "Anthropic", /^Claude$/);
    expect(screen.getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "Claude Agent"
    );
    expect(
      await optionNames(user, screen.getByRole("combobox", { name: "Agent harness" }))
    ).toEqual(["Claude Agent"]);
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    expect(sentBody(0).settings.defaults).toMatchObject({
      harness: "claude",
      model: "anthropic/claude-sonnet-4-6",
      providerSelections: {
        anthropic: { mode: "provider_account", accountId: ANTHROPIC_SUBSCRIPTION_ID },
      },
    });
  });

  it("replaces the model and drops an effort the new provider's model cannot use", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: { model: "openai/gpt-6-sol", reasoningEffort: "xhigh" } },
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    expect(globalAuthSelect()).toHaveTextContent("OpenAI · Default connection");
    expect(screen.getByRole("combobox", { name: "Default reasoning effort" })).toHaveTextContent(
      "xhigh"
    );

    await chooseConnection(user, globalAuthSelect(), "Anthropic");
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.getByRole("combobox", { name: "Default reasoning effort" })).toHaveTextContent(
      "Use model default"
    );
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const { defaults } = sentBody(0).settings;
    expect(defaults).toMatchObject({ model: "anthropic/claude-sonnet-4-6" });
    expect(defaults).not.toHaveProperty("harness");
    expect(defaults).not.toHaveProperty("reasoningEffort");
  });

  it("saves a Claude Agent default with its required model and no effort", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: null });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    await chooseClassificationModel(user);

    await chooseConnection(user, globalAuthSelect(), "Anthropic");
    await user.click(screen.getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "Claude Agent" }));
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.queryByText(/Choose a default model/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const { defaults } = sentBody(0).settings;
    expect(defaults).toMatchObject({ harness: "claude", model: "anthropic/claude-sonnet-4-6" });
    expect(defaults).not.toHaveProperty("reasoningEffort");
  });

  it("choosing System default clears the harness, model, effort and pins", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-5.6-sol",
          reasoningEffort: "high",
          providerSelections: { openai: { mode: "api_key" } },
        },
      },
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Agent harness" })).toHaveTextContent("Codex");

    await user.click(globalAuthSelect());
    await user.click(await screen.findByRole("option", { name: "System default" }));
    expect(globalAuthSelect()).toHaveTextContent("System default");
    expect(screen.queryByRole("combobox", { name: "Agent harness" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Default model" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const { defaults } = sentBody(0).settings;
    for (const key of ["harness", "model", "reasoningEffort", "providerSelections"]) {
      expect(defaults).not.toHaveProperty(key);
    }
  });

  it("explains the harness and describes it for assistive technology", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: { defaults: { model: "anthropic/claude-sonnet-4-6" } } });
    render(<LinearIntegrationSettings />);
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    expect(harness).toHaveAttribute("aria-describedby", "linear-harness-help");
    expect(screen.getByText(/Linear refuses to launch a session/)).toBeInTheDocument();
    expect(screen.queryByText(/will fall back to OpenCode/)).toBeNull();
    expect(await optionNames(user, harness)).toContain("Claude Agent");
  });

  it("requires a model for a saved global Claude Agent default until a provider is chosen", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: { defaults: { harness: "claude" } } });
    render(<LinearIntegrationSettings />);

    expect(screen.getAllByText(/Choose a default model Claude Agent can run/)).toHaveLength(1);
    expect(screen.getByText(/Choose an authentication provider first/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await chooseConnection(user, globalAuthSelect(), "Anthropic");
    expect(screen.getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "Claude Agent"
    );
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.queryByText(/Choose a default model/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("offers Codex reasoning efforts for global defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-5.6-sol",
          reasoningEffort: "max",
        },
      },
    });

    render(<LinearIntegrationSettings />);

    const reasoning = screen.getByRole("combobox", { name: "Default reasoning effort" });
    expect(reasoning).toHaveTextContent("max");
    await user.click(reasoning);
    expect(screen.getByRole("option", { name: "max" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "none" })).not.toBeInTheDocument();
  });

  it("flags a saved model whose provider is not connected and keeps it visible", () => {
    modelState.providerConnections = [{ id: "openai", apiKey: true, subscription: false }];
    setupSWR({ settings: { defaults: { model: "anthropic/claude-sonnet-4-6" } } });
    render(<LinearIntegrationSettings />);

    expect(globalAuthSelect()).toHaveTextContent("Anthropic · Not connected");
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(screen.getByText(/Anthropic not connected/)).toHaveTextContent(
      "New sessions fall back to a connected model until it is connected."
    );
  });

  it("says when no model is selectable because no provider is connected", () => {
    modelState.providerConnections = [];
    setupSWR({ settings: null });
    render(<LinearIntegrationSettings />);

    expect(
      screen.getByText(/No enabled model OpenCode can run has a connected provider/)
    ).toBeVisible();
  });
});

describe("LinearIntegrationSettings global pins", () => {
  it("saves global pins, dropping one the new harness does not run", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: {
        defaults: {
          model: "anthropic/claude-sonnet-4-6",
          providerSelections: { openai: { mode: "api_key" }, anthropic: { mode: "api_key" } },
        },
      },
    });
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    // Unrelated edit on OpenCode: both pins are kept.
    await user.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0).settings.defaults.providerSelections).toEqual({
      openai: { mode: "api_key" },
      anthropic: { mode: "api_key" },
    });

    // Claude Agent does not run OpenAI, so that pin is not saved.
    await user.click(screen.getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "Claude Agent" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    expect(sentBody(1).settings.defaults).toMatchObject({ harness: "claude" });
    expect(sentBody(1).settings.defaults.providerSelections).toEqual({
      anthropic: { mode: "api_key" },
    });
  });

  it("keeps an API-key pin for the classifier's provider on Codex and drops a subscription pin", async () => {
    const user = userEvent.setup();
    const keyPin = { mode: "api_key" as const, accountId: "k".repeat(32) };
    setupSWR({
      settings: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-6-sol",
          providerSelections: { anthropic: keyPin },
        },
      },
    });
    vi.mocked(browserApiFetch).mockImplementation(async () => Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    expect(screen.getByText(/Used for classification only/)).toBeVisible();

    const savedPins = (call: number) => sentBody(call).settings.defaults.providerSelections;

    await user.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(savedPins(0)).toEqual({ anthropic: keyPin });

    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: "OpenCode" }));
    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    await user.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    expect(savedPins(1)).toEqual({ anthropic: keyPin });
  });

  it("keeps the classifier's API-key pin across a connection change, but not a return to System default", async () => {
    const user = userEvent.setup();
    const keyPin = { mode: "api_key" as const, accountId: "k".repeat(32) };
    connectionState.accounts = [subscriptionAccount("openai", OPENAI_SUBSCRIPTION_ID)];
    setupSWR({
      settings: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-6-sol",
          providerSelections: { anthropic: keyPin },
        },
      },
    });
    vi.mocked(browserApiFetch).mockImplementation(async () => Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    await chooseConnection(user, globalAuthSelect(), "OpenAI", /^ChatGPT$/);
    expect(screen.getByText(/Used for classification only/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0).settings.defaults.providerSelections).toEqual({
      anthropic: keyPin,
      openai: { mode: "provider_account", accountId: OPENAI_SUBSCRIPTION_ID },
    });

    await user.click(globalAuthSelect());
    await user.click(await screen.findByRole("option", { name: "System default" }));
    expect(screen.queryByRole("combobox", { name: "Agent harness" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    expect(sentBody(1).settings.defaults).not.toHaveProperty("providerSelections");
  });

  it("keeps other providers' pins when the connection changes, for model labels and classification", async () => {
    const user = userEvent.setup();
    const openaiPin = { mode: "api_key" as const, accountId: "k".repeat(32) };
    const anthropicPin = { mode: "api_key" as const, accountId: "l".repeat(32) };
    connectionState.accounts = [subscriptionAccount("anthropic", ANTHROPIC_SUBSCRIPTION_ID)];
    setupSWR({
      settings: {
        defaults: {
          model: "anthropic/claude-sonnet-4-6",
          providerSelections: { openai: openaiPin, anthropic: anthropicPin },
        },
      },
      overrides: [{ repo: "acme/web", settings: {} }],
    });
    vi.mocked(browserApiFetch).mockImplementation(async () => Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    // The repository starts from the global pins, which its own replace as a whole.
    const row = repoRow("acme/web");
    await chooseConnection(
      user,
      within(row).getByRole("combobox", { name: "Authentication provider" }),
      "OpenAI"
    );
    await user.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0).settings.providerSelections).toEqual({ anthropic: anthropicPin });

    await chooseConnection(user, globalAuthSelect(), "OpenAI");
    await user.click(screen.getAllByRole("button", { name: "Save" })[0]);
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    expect(sentBody(1).settings.defaults.providerSelections).toEqual({ anthropic: anthropicPin });
  });

  it("drops a subscription pin for the classifier's provider on Codex", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-6-sol",
          providerSelections: {
            anthropic: { mode: "provider_account", accountId: "a".repeat(32) },
          },
        },
      },
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    await user.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0).settings.defaults).not.toHaveProperty("providerSelections");
  });
});

describe("LinearIntegrationSettings authentication provider (repository override)", () => {
  it("shows only the provider choice, as 'Use global settings', until one is chosen", () => {
    setupSWR({
      settings: { defaults: {} },
      overrides: [{ repo: "acme/web", settings: {} }],
    });
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");

    expect(
      within(row).getByRole("combobox", { name: "Authentication provider" })
    ).toHaveTextContent("Use global settings");
    expect(within(row).queryByRole("combobox", { name: "Agent harness" })).not.toBeInTheDocument();
    expect(within(row).queryByRole("combobox", { name: "Model" })).not.toBeInTheDocument();
  });

  it("filters repository harnesses and models by the connection and saves an explicit override", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      overrides: [{ repo: "acme/web", settings: {} }],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    const auth = within(row).getByRole("combobox", { name: "Authentication provider" });

    await chooseConnection(user, auth, "Anthropic");
    const harness = within(row).getByRole("combobox", { name: "Agent harness" });
    const model = within(row).getByRole("combobox", { name: "Model" });
    expect(harness).toHaveTextContent("Inherit (Claude Agent)");
    expect(await optionNames(user, harness)).toEqual([
      "Inherit (Claude Agent)",
      "OpenCode",
      "Claude Agent",
    ]);
    expect(await optionNames(user, model)).toEqual(["Claude Sonnet 4.6"]);

    // The inherited Claude Agent cannot run OpenAI, so the repository moves to the first that can.
    await chooseConnection(user, auth, "OpenAI");
    expect(harness).toHaveTextContent("OpenCode");
    expect(await optionNames(user, harness)).toEqual(["OpenCode", "Codex"]);
    expect(await optionNames(user, model)).toEqual(["GPT 6 Sol", "GPT 5.6 Sol"]);
    await user.click(model);
    await user.click(await screen.findByRole("option", { name: "GPT 5.6 Sol" }));
    await user.click(within(row).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(sentBody(0).settings).toMatchObject({
      harness: "opencode",
      model: "openai/gpt-5.6-sol",
      providerSelections: {},
    });
  });

  it("pins a subscription connection for the repository", async () => {
    const user = userEvent.setup();
    connectionState.accounts = [subscriptionAccount("anthropic", ANTHROPIC_SUBSCRIPTION_ID)];
    setupSWR({
      settings: { defaults: {} },
      overrides: [{ repo: "acme/web", settings: {} }],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");

    await chooseConnection(
      user,
      within(row).getByRole("combobox", { name: "Authentication provider" }),
      "Anthropic",
      /^Claude$/
    );
    expect(within(row).getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "Claude Agent"
    );
    await user.click(within(row).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(sentBody(0).settings).toMatchObject({
      harness: "claude",
      model: "anthropic/claude-sonnet-4-6",
      providerSelections: {
        anthropic: { mode: "provider_account", accountId: ANTHROPIC_SUBSCRIPTION_ID },
      },
    });
  });

  it("sends repo selections only when overriding, and keeps a stored {} as an override", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: {} },
      overrides: [{ repo: "acme/web", settings: { providerSelections: {} } }],
    });
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");

    await user.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    await user.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0).settings).toMatchObject({ providerSelections: {} });

    // Choosing a connection and then going back to the global settings drops the override.
    const auth = within(row).getByRole("combobox", { name: "Authentication provider" });
    await chooseConnection(user, auth, "OpenAI");
    await user.click(auth);
    await user.click(await screen.findByRole("option", { name: "Use global settings" }));
    expect(within(row).queryByRole("combobox", { name: "Agent harness" })).not.toBeInTheDocument();
    await user.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    const { settings } = sentBody(1);
    for (const key of ["providerSelections", "harness", "model", "reasoningEffort"]) {
      expect(settings).not.toHaveProperty(key);
    }
  });

  it("shows the connection a repo model inherits from the global pins without saving it", async () => {
    connectionState.accounts = [subscriptionAccount("openai", OPENAI_SUBSCRIPTION_ID)];
    setupSWR({
      settings: {
        defaults: {
          model: "openai/gpt-6-sol",
          providerSelections: {
            openai: { mode: "provider_account", accountId: OPENAI_SUBSCRIPTION_ID },
          },
        },
      },
      overrides: [{ repo: "acme/web", settings: { model: "openai/gpt-6-sol" } }],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    expect(
      within(row).getByRole("combobox", { name: "Authentication provider" })
    ).toHaveTextContent("OpenAI · ChatGPT");

    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(sentBody(0).settings).not.toHaveProperty("providerSelections");
  });

  it("resets provider-less and sparse overrides to the global settings", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: {} },
      overrides: [
        { repo: "acme/web", settings: { harness: "opencode", reasoningEffort: "high" } },
        { repo: "acme/empty", settings: { providerSelections: {} } },
        { repo: "acme/none", settings: {} },
      ],
    });
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    expect(
      within(repoRow("acme/none")).queryByRole("button", { name: "Reset to global settings" })
    ).toBeNull();
    for (const [index, name] of ["acme/web", "acme/empty"].entries()) {
      const row = repoRow(name);
      await user.click(within(row).getByRole("button", { name: "Reset to global settings" }));
      await user.click(within(row).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(index + 1));
      const { settings } = sentBody(index);
      for (const key of ["providerSelections", "harness", "model", "reasoningEffort"]) {
        expect(settings).not.toHaveProperty(key);
      }
    }
  });

  it("keeps a legacy model-only override saving without selections, and shows its provider", async () => {
    setupSWR({
      settings: { defaults: {} },
      overrides: [{ repo: "acme/web", settings: { model: "openai/gpt-6-sol" } }],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    expect(
      within(row).getByRole("combobox", { name: "Authentication provider" })
    ).toHaveTextContent("OpenAI · Default connection");
    expect(within(row).getByRole("combobox", { name: "Model" })).toHaveTextContent("GPT 6 Sol");

    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(sentBody(0).settings).toMatchObject({ model: "openai/gpt-6-sol" });
    expect(sentBody(0).settings).not.toHaveProperty("providerSelections");
  });

  it("does not warn about a retired repo model's effort that launches drop", () => {
    const settings = { model: "deepseek/deepseek-v4-flash", reasoningEffort: "high" };
    setupSWR({ settings: {}, overrides: [{ repo: "acme/web", settings }] });

    render(<LinearIntegrationSettings />);

    expect(repoRow("acme/web")).not.toHaveTextContent("will be refused");
  });

  it("saves other settings while the global and repo models are retired", async () => {
    const retired = { model: "openai/gpt-5.3-codex", reasoningEffort: "high" };
    setupSWR({
      settings: { defaults: retired },
      overrides: [{ repo: "acme/web", settings: retired }],
    });
    vi.mocked(browserApiFetch).mockImplementation(async () => Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    fireEvent.click(screen.getByRole("checkbox", { name: "Emit tool progress activities" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    expect(sentBody(0).settings.defaults).toMatchObject(retired);

    const row = repoRow("acme/web");
    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    expect(sentBody(1).settings).toMatchObject(retired);
  });

  it.each([undefined, "anthropic/claude-sonnet-4-6", "openai/gpt-6-sol"])(
    "saves a repo model with an explicit Claude harness despite global model=%s",
    async (inheritedModel) => {
      const user = userEvent.setup();
      setupSWR({
        settings: { defaults: { model: inheritedModel } },
        overrides: [{ repo: "acme/web", settings: {} }],
      });
      vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
      render(<LinearIntegrationSettings />);
      const row = repoRow("acme/web");

      await chooseConnection(
        user,
        within(row).getByRole("combobox", { name: "Authentication provider" }),
        "Anthropic"
      );
      await user.click(within(row).getByRole("combobox", { name: "Agent harness" }));
      await user.click(await screen.findByRole("option", { name: "Claude Agent" }));

      expect(within(row).getByRole("combobox", { name: "Model" })).toHaveTextContent(
        "Claude Sonnet 4.6"
      );
      expect(within(row).queryByText(/requires a model at the same level/)).not.toBeInTheDocument();
      await user.click(within(row).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
      expect(sentBody(0).settings).toMatchObject({
        harness: "claude",
        model: "anthropic/claude-sonnet-4-6",
      });
    }
  );

  it("requires a model for a stored explicit Claude harness and asks for a provider first", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: {} },
      overrides: [{ repo: "acme/web", settings: { harness: "claude" } }],
    });
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));

    expect(within(row).getByText(/requires a model at the same level/)).toBeInTheDocument();
    expect(within(row).getByText(/Choose an authentication provider first/)).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    expect(browserApiFetch).not.toHaveBeenCalled();

    await chooseConnection(
      user,
      within(row).getByRole("combobox", { name: "Authentication provider" }),
      "Anthropic"
    );
    expect(within(row).getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    expect(within(row).getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it.each([
    { globalModel: "anthropic/claude-sonnet-4-6", repoModel: undefined, warns: false },
    { globalModel: undefined, repoModel: undefined, warns: false },
    { globalModel: "openai/gpt-5", repoModel: undefined, warns: false },
    { globalModel: "openai/gpt-6-sol", repoModel: undefined, warns: true },
    { globalModel: "anthropic/claude-sonnet-4-6", repoModel: "openai/gpt-6-sol", warns: true },
  ])("warns without blocking sparse saves: %j", async (selection) => {
    setupSWR({
      settings: { defaults: { harness: "claude", model: selection.globalModel } },
      overrides: [{ repo: "acme/web", settings: { model: selection.repoModel } }],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    expect(within(row).queryByText(/requires a model at the same level/)).not.toBeInTheDocument();
    expect(within(row).queryByText(/will fall back to OpenCode/)).not.toBeInTheDocument();
    const warning = within(row).queryByText(/Sessions using this default model will be refused/);
    if (selection.warns) {
      expect(warning).toHaveTextContent("cannot run on the Claude Agent harness");
    } else {
      expect(warning).not.toBeInTheDocument();
    }
    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    expect(within(row).getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(sentBody(0).settings).toEqual({
      allowUserPreferenceOverride: true,
      allowLabelModelOverride: true,
      emitToolProgressActivities: false,
      ...(selection.repoModel ? { model: selection.repoModel } : {}),
    });
  });

  it("updates the non-blocking warning when the global harness changes", async () => {
    setupSWR({
      settings: { defaults: { model: "anthropic/claude-sonnet-4-6" } },
      overrides: [{ repo: "acme/web", settings: { model: "openai/gpt-6-sol" } }],
    });
    const { rerender } = render(<LinearIntegrationSettings />);
    expect(screen.queryByText(/Sessions using this default model will be refused/)).toBeNull();

    setupSWR({
      settings: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      overrides: [{ repo: "acme/web", settings: { model: "openai/gpt-6-sol" } }],
    });
    rerender(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    expect(
      within(row).getByText(/Sessions using this default model will be refused/)
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(row).getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "OpenCode" }));
    expect(within(row).queryByText(/Sessions using this default model will be refused/)).toBeNull();
    expect(within(row).getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("keeps a sparse effort the inherited harness cannot run, and warns", async () => {
    setupSWR({
      settings: { defaults: { model: "openai/gpt-5.6-sol" } },
      overrides: [
        {
          repo: "acme/web",
          settings: { model: "openai/gpt-5.6-sol", reasoningEffort: "none" },
        },
      ],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    const view = render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");
    expect(within(row).queryByText(/Sessions using this default model will be refused/)).toBeNull();

    setupSWR({
      settings: { defaults: { harness: "codex", model: "openai/gpt-5.6-sol" } },
      overrides: [
        {
          repo: "acme/web",
          settings: { model: "openai/gpt-5.6-sol", reasoningEffort: "none" },
        },
      ],
    });
    view.rerender(<LinearIntegrationSettings />);

    expect(
      within(row).getByText(/Sessions using this default model will be refused/)
    ).toHaveTextContent(
      'Reasoning effort "none" cannot run on openai/gpt-5.6-sol with the Codex harness.'
    );

    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    fireEvent.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mutateMock).toHaveBeenCalledWith(repoKey));
    expect(sentBody(0).settings).toMatchObject({
      model: "openai/gpt-5.6-sol",
      reasoningEffort: "none",
    });
  });

  it.each([undefined, "openai/gpt-6-sol", "anthropic/unknown-model"])(
    "blocks a missing, incompatible, or impossible stored explicit model at both levels: %s",
    (model) => {
      setupSWR({
        settings: { defaults: { harness: "claude", model } },
        overrides: [{ repo: "acme/web", settings: { harness: "claude", model } }],
      });
      render(<LinearIntegrationSettings />);
      fireEvent.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
      const row = repoRow("acme/web");
      fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
      for (const save of screen.getAllByRole("button", { name: "Save" })) {
        expect(save).toBeDisabled();
        fireEvent.click(save);
      }
      expect(browserApiFetch).not.toHaveBeenCalled();
    }
  );

  it("replaces an override's model and drops its effort when the provider changes", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: null,
      overrides: [
        {
          repo: "acme/web",
          settings: { harness: "opencode", model: "openai/gpt-6-sol", reasoningEffort: "xhigh" },
        },
      ],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");

    await chooseConnection(
      user,
      within(row).getByRole("combobox", { name: "Authentication provider" }),
      "Anthropic"
    );
    expect(within(row).getByRole("combobox", { name: "Agent harness" })).toHaveTextContent(
      "OpenCode"
    );
    expect(within(row).getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "Claude Sonnet 4.6"
    );
    await user.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    expect(sentBody(0).settings).toMatchObject({
      harness: "opencode",
      model: "anthropic/claude-sonnet-4-6",
      providerSelections: {},
    });
    expect(sentBody(0).settings).not.toHaveProperty("reasoningEffort");
  });

  it("inherits the harness, model and authentication again with 'Use global settings'", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      overrides: [
        { repo: "acme/web", settings: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      ],
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    const row = repoRow("acme/web");

    const auth = within(row).getByRole("combobox", { name: "Authentication provider" });
    await user.click(auth);
    await user.click(await screen.findByRole("option", { name: "Use global settings" }));
    await user.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    for (const key of ["harness", "model", "providerSelections"]) {
      expect(sentBody(0).settings).not.toHaveProperty(key);
    }
  });

  it("keeps a stored explicit harness without a model when saving other fields", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
      overrides: [{ repo: "acme/web", settings: { harness: "opencode" } }],
    });
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    await user.click(globalAuthSelect());
    await user.click(await screen.findByRole("option", { name: "System default" }));
    await user.click(screen.getAllByRole("button", { name: "Save" })[0]);
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(1));
    for (const key of ["harness", "model"]) {
      expect(sentBody(0).settings.defaults).not.toHaveProperty(key);
    }

    const row = repoRow("acme/web");
    fireEvent.click(within(row).getByRole("checkbox", { name: "Tool updates" }));
    await user.click(within(row).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalledTimes(2));
    expect(sentBody(1).settings).toMatchObject({ harness: "opencode" });
    expect(sentBody(1).settings).not.toHaveProperty("model");
    expect(sentBody(1).settings).not.toHaveProperty("providerSelections");
  });
});

describe("LinearIntegrationSettings classification model", () => {
  async function classifierOptionNames(user: ReturnType<typeof userEvent.setup>) {
    await user.click(getClassificationModelPicker());
    const names = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.querySelector("span")?.textContent ?? option.textContent);
    await user.keyboard("{Escape}");
    return names;
  }

  it("offers only API-key providers and explains a subscription-only provider", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [
      { id: "anthropic", apiKey: false, subscription: true },
      { id: "openai", apiKey: true, subscription: false },
    ];
    setupSWR({ settings: null });
    render(<LinearIntegrationSettings />);

    const names = await classifierOptionNames(user);
    expect(names).toContain("GPT 5.4");
    expect(names.some((name) => name?.startsWith("Claude"))).toBe(false);
    expect(
      screen.getByText(/Anthropic is connected by subscription only, so its models are not offered/)
    ).toBeInTheDocument();
  });

  it("shows an empty state when no provider is connected by API key", () => {
    modelState.providerConnections = [];
    setupSWR({ settings: null });
    render(<LinearIntegrationSettings />);

    const notice = screen.getByText(/No model can be used for classification/);
    expect(within(notice).getByRole("link")).toHaveAttribute(
      "href",
      "/settings?tab=model-providers"
    );
  });

  it("always sends the classification model and blocks saving without one", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: { defaults: { unboundChannels: "workspace" } },
      classificationModel: null,
    });
    vi.mocked(browserApiFetch).mockResolvedValue(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    await user.click(screen.getByRole("checkbox", { name: "Allow user model preferences" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await chooseClassificationModel(user, "GPT 5.4");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const body = JSON.parse(String(vi.mocked(browserApiFetch).mock.calls[0][1]?.body));
    expect(body.settings.defaults.classificationModel).toBe("openai/gpt-5.4");
  });

  it("keeps a saved model that is no longer usable visible, flagged, and disabled in the list", async () => {
    modelState.providerConnections = [{ id: "openai", apiKey: true, subscription: false }];
    setupSWR({ settings: { defaults: {} } });
    render(<LinearIntegrationSettings />);

    expect(getClassificationModelPicker()).toHaveTextContent(
      "Claude Haiku 4.5 (Anthropic API key needed)"
    );
    expect(screen.getByText(/needs an API key for Anthropic, and none is connected/)).toBeVisible();

    const user = userEvent.setup();
    await user.click(getClassificationModelPicker());
    const savedOption = screen.getByRole("option", {
      name: "Claude Haiku 4.5 (Anthropic API key needed)",
    });
    expect(savedOption).toHaveAttribute("aria-disabled", "true");
    expect(savedOption.tagName).not.toBe("BUTTON");
    await user.click(savedOption);
    expect(getClassificationModelPicker()).toHaveTextContent(
      "Claude Haiku 4.5 (Anthropic API key needed)"
    );
  });

  it("exposes the active option on the trigger during keyboard navigation", async () => {
    const user = userEvent.setup();
    setupSWR({ settings: null });
    render(<LinearIntegrationSettings />);

    const trigger = getClassificationModelPicker();
    await user.click(trigger);
    const options = within(screen.getByRole("listbox")).getAllByRole("option");
    expect(trigger).toHaveAttribute("aria-activedescendant", options[0].id);

    await user.keyboard("{ArrowDown}");
    expect(trigger).toHaveAttribute("aria-activedescendant", options[1].id);
  });

  it("shows a classification save error beside the picker", async () => {
    const user = userEvent.setup();
    const error = 'Classification model "x" needs an API key for OpenAI.';
    setupSWR({ settings: { defaults: {} } });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(
      Response.json({ error, code: "provider_not_connected" }, { status: 400 })
    );
    render(<LinearIntegrationSettings />);

    await user.click(screen.getByRole("checkbox", { name: "Emit tool progress activities" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    expect(toastError).toHaveBeenCalledWith(error);
  });

  it("clears a provider save error when the session model, harness or connection changes", async () => {
    const user = userEvent.setup();
    const error = 'Model "openai/gpt-6-sol" needs a connection for OpenAI.';
    setupSWR({ settings: { defaults: { model: "openai/gpt-6-sol" } } });
    vi.mocked(browserApiFetch).mockImplementation(async () =>
      Response.json({ error, code: "provider_not_connected" }, { status: 400 })
    );
    render(<LinearIntegrationSettings />);

    const failSave = async () => {
      await user.click(screen.getByRole("checkbox", { name: "Emit tool progress activities" }));
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(error);
    };

    await failSave();
    await user.click(screen.getByRole("combobox", { name: "Default model" }));
    await user.click(await screen.findByRole("option", { name: "GPT 5.6 Sol" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await failSave();
    await user.click(screen.getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await failSave();
    await chooseConnection(user, globalAuthSelect(), "Anthropic");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reset keeps the saved classification model and restores the other defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      settings: {
        enabledRepos: ["acme/web"],
        defaults: { unboundChannels: "reject", issueSessionInstructions: "Be brief." },
      },
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    mutateMock.mockImplementation((key: string, update: unknown) => {
      setupSWR({ settings: seeded(key, update).settings, classificationModel: null });
    });
    const view = render(<LinearIntegrationSettings />);

    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "The saved classification model is kept."
    );
    await user.click(screen.getByRole("button", { name: "Reset" }));

    const resetBody = { settings: { defaults: { classificationModel: CLASSIFIER_MODEL } } };
    await waitFor(() => expect(lastSeeded(globalKey)).toEqual(resetBody));
    expect(browserApiFetch).toHaveBeenCalledWith(globalKey, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(resetBody),
    });
    view.rerender(<LinearIntegrationSettings />);
    expect(getClassificationModelPicker()).toHaveTextContent("Claude Haiku 4.5");
    expect(screen.getByRole("combobox", { name: "Unbound Linear teams" })).toHaveTextContent(
      "Create workspace-level sessions"
    );
    expect(screen.getByRole("textbox", { name: "Issue Session Instructions" })).toHaveValue("");
  });

  it("reset resends an unsupported saved model unchanged and keeps the status issue", async () => {
    const user = userEvent.setup();
    const status: IntegrationConfigurationStatus = {
      configured: false,
      botDeployed: true,
      issues: [
        {
          code: "classification_model_unsupported",
          message: "Noop cannot be used for classification.",
        },
      ],
    };
    modelState.providerConnections = [{ id: "anthropic", apiKey: true, subscription: false }];
    setupSWR({
      settings: { defaults: { unboundChannels: "reject" } },
      classificationModel: "noop/default",
      status,
    });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);
    expect(screen.getByRole("status", { name: "Not configured" })).toHaveTextContent(
      "Noop cannot be used for classification."
    );

    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    expect(JSON.parse(String(vi.mocked(browserApiFetch).mock.calls[0][1]?.body))).toEqual({
      settings: { defaults: { classificationModel: "noop/default" } },
    });
    await waitFor(() => expect(lastSeeded(globalKey)?.status).toEqual(status));
  });

  it("shows the not-configured notice only while the bot is deployed", () => {
    const status: IntegrationConfigurationStatus = {
      configured: false,
      botDeployed: true,
      issues: [
        {
          code: "provider_not_connected",
          provider: "anthropic",
          message: "Classification model needs an API key for Anthropic.",
        },
      ],
    };
    setupSWR({ settings: null, status });
    const view = render(<LinearIntegrationSettings />);
    expect(screen.getByRole("status", { name: "Not configured" })).toHaveTextContent(
      "Classification model needs an API key for Anthropic."
    );

    setupSWR({ settings: null, status: { ...status, botDeployed: false } });
    view.rerender(<LinearIntegrationSettings />);
    expect(screen.queryByRole("status", { name: "Not configured" })).not.toBeInTheDocument();
  });

  it("resends an unusable saved model unchanged when saving other fields", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [{ id: "openai", apiKey: true, subscription: false }];
    setupSWR({ settings: { defaults: {} } });
    vi.mocked(browserApiFetch).mockResolvedValueOnce(Response.json({ ok: true }));
    render(<LinearIntegrationSettings />);

    await user.click(screen.getByRole("checkbox", { name: "Emit tool progress activities" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(browserApiFetch).toHaveBeenCalled());
    const body = JSON.parse(String(vi.mocked(browserApiFetch).mock.calls[0][1]?.body));
    expect(body.settings.defaults.classificationModel).toBe(CLASSIFIER_MODEL);
  });
});
