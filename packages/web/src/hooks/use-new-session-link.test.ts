// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ModelCategory, ValidModel } from "@open-inspect/shared/models";
import type { Repo } from "@/hooks/use-repos";
import { useNewSessionLink } from "./use-new-session-link";

const toastMocks = vi.hoisted(() => ({ toast: vi.fn(), error: vi.fn() }));
const toastError = toastMocks.error;
vi.mock("sonner", () => ({ toast: Object.assign(toastMocks.toast, { error: toastMocks.error }) }));

function repo(fullName: string): Repo {
  const separator = fullName.lastIndexOf("/");
  return {
    id: fullName.length,
    fullName,
    owner: fullName.slice(0, separator),
    name: fullName.slice(separator + 1),
    description: null,
    private: false,
    defaultBranch: "main",
  };
}

function modelGroup(...ids: ValidModel[]): ModelCategory {
  return {
    category: "Anthropic",
    models: ids.map((id) => ({ id, name: id, description: "" })),
  };
}

type Props = Parameters<typeof useNewSessionLink>[0];

function renderLink(initial: Partial<Props> = {}) {
  const props: Props = {
    promptReady: true,
    prompt: "",
    setPrompt: vi.fn(),
    repos: [repo("acme/web")],
    reposLoading: false,
    selectRepository: vi.fn(),
    selectRepositories: vi.fn(),
    availableHarnesses: ["opencode", "claude"],
    harness: "opencode",
    selectHarness: vi.fn(),
    modelsLoading: false,
    modelOptions: [modelGroup("anthropic/claude-sonnet-5-5")],
    selectModel: vi.fn(),
    ...initial,
  };
  const view = renderHook((current: Props) => useNewSessionLink(current), {
    initialProps: props,
  });
  return { props, ...view };
}

describe("useNewSessionLink", () => {
  beforeEach(() => {
    toastError.mockReset();
    toastMocks.toast.mockReset();
  });
  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("fills the prompt, selects the repository and clears the link from the URL", () => {
    window.history.replaceState(
      null,
      "",
      "/?repository=ACME%2Fweb&source=runbook&prompt=Fix+it&team=t1"
    );

    const { props } = renderLink();

    expect(props.setPrompt).toHaveBeenCalledExactlyOnceWith("Fix it");
    expect(props.selectRepository).toHaveBeenCalledExactlyOnceWith("acme/web");
    expect(window.location.search).toBe("?team=t1");
  });

  it("waits for the prompt draft and repositories before applying them once", () => {
    window.history.replaceState(null, "", "/?repository=acme%2Fweb&prompt=Fix+it");

    const { props, rerender } = renderLink({ promptReady: false, reposLoading: true, repos: [] });
    expect(props.setPrompt).not.toHaveBeenCalled();
    expect(props.selectRepository).not.toHaveBeenCalled();

    rerender({ ...props, promptReady: true, reposLoading: false, repos: [repo("acme/web")] });
    rerender({ ...props, promptReady: true, reposLoading: false, repos: [repo("acme/web")] });

    expect(props.setPrompt).toHaveBeenCalledExactlyOnceWith("Fix it");
    expect(props.selectRepository).toHaveBeenCalledExactlyOnceWith("acme/web");
  });

  it("reports a missing repository once and selects it if the list later includes it", () => {
    window.history.replaceState(null, "", "/?repository=acme%2Fsecret&prompt=Fix+it");

    const { props, rerender } = renderLink();

    expect(props.selectRepository).not.toHaveBeenCalled();
    expect(props.setPrompt).toHaveBeenCalledWith("Fix it");
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      "Repository acme/secret is not available here."
    );

    rerender({ ...props, repos: [repo("acme/web"), repo("acme/other")] });
    expect(toastError).toHaveBeenCalledOnce();

    rerender({ ...props, repos: [repo("acme/web"), repo("acme/secret")] });
    expect(props.selectRepository).toHaveBeenCalledExactlyOnceWith("acme/secret");
  });

  it("keeps the repository pending while the list is empty, as after a failed fetch", () => {
    window.history.replaceState(null, "", "/?repository=acme%2Fweb");

    const { props, rerender } = renderLink({ repos: [] });
    expect(toastError).not.toHaveBeenCalled();
    expect(props.selectRepository).not.toHaveBeenCalled();

    rerender({ ...props, repos: [repo("acme/web")] });
    expect(props.selectRepository).toHaveBeenCalledExactlyOnceWith("acme/web");
  });

  it("stops waiting for a linked repository once the person picks a target", () => {
    window.history.replaceState(null, "", "/?repository=acme%2Fweb");

    const { props, result, rerender } = renderLink({ repos: [] });
    result.current.cancelPendingRepository();
    rerender({ ...props, repos: [repo("acme/web")] });

    expect(props.selectRepository).not.toHaveBeenCalled();
  });

  it("offers to restore an unsent draft the link replaces", () => {
    window.history.replaceState(null, "", "/?prompt=Fix+it");

    const { props } = renderLink({ prompt: "my draft" });

    expect(props.setPrompt).toHaveBeenCalledExactlyOnceWith("Fix it");
    expect(toastMocks.toast).toHaveBeenCalledOnce();
    const [message, options] = toastMocks.toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(message).toBe("Replaced your unsent draft");
    options.action.onClick();
    expect(props.setPrompt).toHaveBeenLastCalledWith("my draft");
  });

  it("fills an empty composer without a restore offer", () => {
    window.history.replaceState(null, "", "/?prompt=Fix+it");

    renderLink();

    expect(toastMocks.toast).not.toHaveBeenCalled();
  });

  it("selects several linked repositories together", () => {
    window.history.replaceState(null, "", "/?repository=acme%2Fweb&repository=api");

    const { props } = renderLink({ repos: [repo("acme/web"), repo("acme/api")] });

    expect(props.selectRepository).not.toHaveBeenCalled();
    expect(props.selectRepositories).toHaveBeenCalledExactlyOnceWith(["acme/web", "acme/api"]);
  });

  it("waits for every linked repository before selecting any", () => {
    window.history.replaceState(null, "", "/?repository=acme%2Fweb&repository=acme%2Fapi");

    const { props, rerender } = renderLink();
    expect(props.selectRepositories).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      "Repository acme/api is not available here."
    );

    rerender({ ...props, repos: [repo("acme/web"), repo("acme/api")] });
    expect(props.selectRepositories).toHaveBeenCalledExactlyOnceWith(["acme/web", "acme/api"]);
  });

  it("selects the linked harness, then the model once that harness is active", () => {
    window.history.replaceState(null, "", "/?harness=claude&model=anthropic%2Fclaude-sonnet-5-5");

    const { props, rerender } = renderLink({ modelsLoading: true });
    expect(props.selectHarness).toHaveBeenCalledExactlyOnceWith("claude");
    expect(props.selectModel).not.toHaveBeenCalled();

    rerender({ ...props, modelsLoading: false });
    expect(props.selectModel).not.toHaveBeenCalled();

    rerender({ ...props, modelsLoading: false, harness: "claude" });
    rerender({ ...props, modelsLoading: false, harness: "claude" });
    expect(props.selectModel).toHaveBeenCalledExactlyOnceWith("anthropic/claude-sonnet-5-5");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("waits for credentials before choosing the harness", () => {
    window.history.replaceState(null, "", "/?harness=claude");

    const { props, rerender } = renderLink({ availableHarnesses: undefined });
    expect(props.selectHarness).not.toHaveBeenCalled();

    rerender({ ...props, availableHarnesses: ["claude"] });
    expect(props.selectHarness).toHaveBeenCalledExactlyOnceWith("claude");
  });

  it("reports a harness without credentials and a model the agent cannot run", () => {
    window.history.replaceState(null, "", "/?harness=codex&model=anthropic%2Fclaude-opus-5-5");

    const { props } = renderLink();

    expect(props.selectHarness).not.toHaveBeenCalled();
    expect(props.selectModel).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("The codex agent has no connected credential here.");
    expect(toastError).toHaveBeenCalledWith(
      "The model anthropic/claude-opus-5-5 is not available for this agent."
    );
  });

  it("reports values this workspace does not know", () => {
    window.history.replaceState(null, "", "/?prompt=hi&harness=nope");

    const { props } = renderLink();

    expect(props.setPrompt).toHaveBeenCalledWith("hi");
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      "This link has a harness this workspace does not know."
    );
  });

  it("does nothing without a link", () => {
    window.history.replaceState(null, "", "/?team=t1");

    const { props } = renderLink();

    expect(props.setPrompt).not.toHaveBeenCalled();
    expect(props.selectRepository).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?team=t1");
  });
});
