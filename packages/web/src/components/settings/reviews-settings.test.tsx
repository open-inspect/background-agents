// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { GitHubGlobalConfig } from "@open-inspect/shared/types/integrations";
import { branchPatternsError, parseBranchPatterns, ReviewsSettings } from "./reviews-settings";

expect.extend(matchers);

const { useSWRMock, mutateMock, toastMock, permissionMock } = vi.hoisted(() => ({
  useSWRMock: vi.fn(),
  mutateMock: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn() },
  permissionMock: vi.fn(() => true),
}));

vi.mock("swr", () => ({ default: useSWRMock, mutate: mutateMock }));
vi.mock("sonner", () => ({ toast: toastMock }));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({ hasPermission: permissionMock }),
}));

const fetchMock = vi.fn();
let settings: GitHubGlobalConfig | null;

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  settings = {
    enabledRepos: ["acme/web"],
    defaults: { autoReviewOnOpen: true, codeReviewInstructions: "Be brief" },
  };
  permissionMock.mockReturnValue(true);
  mutateMock.mockReset();
  toastMock.success.mockReset();
  toastMock.error.mockReset();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  useSWRMock.mockReset();
  useSWRMock.mockImplementation(() => ({ data: { settings }, isLoading: false }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function savedSettings(call = 0): GitHubGlobalConfig {
  const [url, init] = fetchMock.mock.calls[call];
  expect(String(url)).toContain("/api/integration-settings/github");
  expect(init.method).toBe("PUT");
  return JSON.parse(init.body).settings;
}

describe("ReviewsSettings", () => {
  it("shows the defaults", () => {
    render(<ReviewsSettings />);

    expect(screen.getByRole("heading", { name: "Reviews & Approvals" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Review timing" })).toHaveTextContent(
      "When a pull request is opened"
    );
    expect(
      screen.getByRole("switch", { name: "Limit review cost per pull request" })
    ).not.toBeChecked();
    expect(screen.getByLabelText("Cost limit in US dollars")).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Skipped branches" })).toHaveValue("");
  });

  it("saves timing and keeps every other GitHub setting", async () => {
    const user = userEvent.setup();
    render(<ReviewsSettings />);

    await user.click(screen.getByRole("combobox", { name: "Review timing" }));
    await user.click(
      await screen.findByRole("option", { name: /On every commit, only when Ready for review/ })
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(savedSettings()).toEqual({
      enabledRepos: ["acme/web"],
      defaults: {
        autoReviewOnOpen: true,
        codeReviewInstructions: "Be brief",
        reviews: { timing: "every_commit_when_ready" },
      },
    });
    expect(mutateMock).toHaveBeenCalledWith("/api/integration-settings/github");
  });

  it("turns the cost limit on, edits it, and turns it off", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ReviewsSettings />);

    await user.click(screen.getByRole("switch", { name: "Limit review cost per pull request" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(savedSettings(0).defaults?.reviews).toEqual({ costLimitUsd: 10 });

    settings = { ...settings, defaults: { ...settings?.defaults, reviews: { costLimitUsd: 10 } } };
    rerender(<ReviewsSettings />);
    const input = screen.getByLabelText("Cost limit in US dollars");
    await waitFor(() => expect(input).toBeEnabled());
    await user.clear(input);
    await user.type(input, "25.5{Enter}");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(savedSettings(1).defaults?.reviews).toEqual({ costLimitUsd: 25.5 });

    settings = {
      ...settings,
      defaults: { ...settings?.defaults, reviews: { costLimitUsd: 25.5 } },
    };
    rerender(<ReviewsSettings />);
    await user.click(screen.getByRole("switch", { name: "Limit review cost per pull request" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(savedSettings(2).defaults?.reviews).toEqual({ costLimitUsd: null });
  });

  it("shows a stored limit exactly and does not rewrite it on blur", async () => {
    settings = { defaults: { reviews: { costLimitUsd: 0.125 } } };
    const user = userEvent.setup();
    render(<ReviewsSettings />);

    const input = screen.getByLabelText("Cost limit in US dollars");
    expect(input).toHaveValue("0.125");
    await user.click(input);
    await user.tab();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a cost limit of zero without saving", async () => {
    settings = { defaults: { reviews: { costLimitUsd: 5 } } };
    const user = userEvent.setup();
    render(<ReviewsSettings />);

    const input = screen.getByLabelText("Cost limit in US dollars");
    await user.clear(input);
    await user.type(input, "0{Enter}");

    expect(screen.getByText("Enter an amount greater than $0.")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves skipped branch patterns on blur, one per line", async () => {
    const user = userEvent.setup();
    render(<ReviewsSettings />);

    const field = screen.getByRole("textbox", { name: "Skipped branches" });
    await user.type(field, "^gh-readonly-queue/{Enter}{Enter}  ^release/  ");
    await user.tab();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(savedSettings().defaults?.reviews).toEqual({
      skippedBranchPatterns: ["^gh-readonly-queue/", "^release/"],
    });
  });

  it("refuses an invalid pattern without saving", async () => {
    const user = userEvent.setup();
    render(<ReviewsSettings />);

    await user.type(screen.getByRole("textbox", { name: "Skipped branches" }), "(unclosed");
    await user.tab();

    expect(screen.getByText('"(unclosed" is not a valid regular expression.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("points to the GitHub settings while auto-review is off", () => {
    settings = { defaults: { autoReviewOnOpen: false } };
    render(<ReviewsSettings />);

    expect(screen.getByRole("link", { name: "GitHub settings" })).toHaveAttribute(
      "href",
      "/settings/integrations/github"
    );
  });

  it("is read-only without integrations.manage", () => {
    permissionMock.mockReturnValue(false);
    render(<ReviewsSettings />);

    expect(screen.getByRole("combobox", { name: "Review timing" })).toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Limit review cost per pull request" })
    ).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Skipped branches" })).toBeDisabled();
  });

  it("shows an error instead of controls when the settings cannot load", () => {
    useSWRMock.mockImplementation(() => ({ error: new Error("down"), isLoading: false }));
    render(<ReviewsSettings />);

    expect(screen.getByRole("alert")).toHaveTextContent("Unable to load review settings");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });
});

describe("branch pattern helpers", () => {
  it("parses one pattern per line", () => {
    expect(parseBranchPatterns(" ^a/ \n\n^b/\n")).toEqual(["^a/", "^b/"]);
  });

  it("reports the first invalid pattern and too many patterns", () => {
    expect(branchPatternsError(["^a/", "[", "("])).toBe('"[" is not a valid regular expression.');
    expect(branchPatternsError(Array.from({ length: 21 }, (_, i) => `^${i}/`))).toBe(
      "Use at most 20 patterns."
    );
    expect(branchPatternsError(["^a/"])).toBeNull();
  });
});
