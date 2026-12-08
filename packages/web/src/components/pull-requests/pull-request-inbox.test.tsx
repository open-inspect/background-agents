// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { ComponentProps } from "react";
import type {
  PullRequestInboxItem,
  PullRequestInboxResponse,
} from "@open-inspect/shared/types/pull-request-inbox";
import { DEFAULT_PULL_REQUEST_INBOX_VIEW } from "@/lib/pull-requests";
import { PullRequestInbox } from "./pull-request-inbox";
import { toUnifiedPatch } from "./pull-request-files";

expect.extend(matchers);
afterEach(() => {
  cleanup();
  inbox.page = undefined;
});

vi.mock("next/link", () => ({
  default: ({ children, ...props }: ComponentProps<"a">) => <a {...props}>{children}</a>,
}));
vi.mock("@/components/sidebar-layout", () => ({
  useSidebarContext: () => ({ isOpen: true }),
  CollapsedSidebarControls: () => null,
}));

const inbox: { page: PullRequestInboxResponse | undefined; loading: boolean } = {
  page: undefined,
  loading: false,
};
vi.mock("@/hooks/use-pull-requests", () => ({
  usePullRequestInbox: () => ({
    page: inbox.page,
    error: undefined,
    loading: inbox.loading,
    validating: false,
  }),
}));

function item(overrides: Partial<PullRequestInboxItem> = {}): PullRequestInboxItem {
  return {
    id: "PR_1",
    number: 6018,
    title: "Let admins resume a paused job",
    url: "https://github.com/acme/aitaas/pull/6018",
    repoOwner: "acme",
    repoName: "aitaas",
    state: "open",
    isDraft: false,
    author: { login: "octocat", avatarUrl: null, isBot: false },
    additions: 1290,
    deletions: 8,
    changedFiles: 12,
    commentCount: 6,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    reviewers: [
      { login: "alice", avatarUrl: null, kind: "user", state: "approved" },
      { login: "bob", avatarUrl: null, kind: "user", state: "requested" },
      { login: "carol", avatarUrl: null, kind: "user", state: "commented" },
      { login: "dave", avatarUrl: null, kind: "user", state: "commented" },
    ],
    checks: "failure",
    ...overrides,
  };
}

function page(
  items: PullRequestInboxItem[],
  hasNextPage = items.length > 0
): PullRequestInboxResponse {
  return {
    items,
    totalCount: items.length,
    startCursor: "s",
    endCursor: "e",
    hasNextPage,
    hasPreviousPage: false,
    viewerLogin: "octocat",
  };
}

describe("PullRequestInbox", () => {
  beforeEach(() => {
    inbox.loading = false;
  });

  it("renders a row with Inspect's metadata line, reviewer stack and checks pill", () => {
    inbox.page = page([item()]);
    render(<PullRequestInbox view={DEFAULT_PULL_REQUEST_INBOX_VIEW} onViewChange={() => {}} />);
    const link = screen.getByRole("link", { name: "Let admins resume a paused job" });
    expect(link).toHaveAttribute("href", "/pull-requests/acme/aitaas/6018");
    expect(screen.getByText("aitaas#6018")).toBeInTheDocument();
    expect(screen.getByText("12 files")).toBeInTheDocument();
    expect(screen.getByText("+1,290")).toBeInTheDocument();
    expect(screen.getByText("6 comments")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByTestId("checks-failure")).toHaveTextContent("Checks failed");
    expect(screen.getByText("Reviewer")).toBeInTheDocument();
  });

  it("offers to show every pull request when nothing awaits review", async () => {
    inbox.page = page([]);
    const onViewChange = vi.fn();
    render(<PullRequestInbox view={DEFAULT_PULL_REQUEST_INBOX_VIEW} onViewChange={onViewChange} />);
    expect(screen.getByText("Nothing awaits your review.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show all pull requests" }));
    expect(onViewChange).toHaveBeenCalledWith(
      expect.objectContaining({ reviewer: null, after: null, before: null })
    );
  });

  it("keeps paging when a page held only pull requests outside the installation", async () => {
    inbox.page = page([], true);
    const onViewChange = vi.fn();
    render(<PullRequestInbox view={DEFAULT_PULL_REQUEST_INBOX_VIEW} onViewChange={onViewChange} />);
    expect(
      screen.getByText("No pull requests from connected repositories on this page.")
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onViewChange).toHaveBeenCalledWith(
      expect.objectContaining({ after: "e", before: null })
    );
  });

  it("does not page with a retained page while the new view loads", () => {
    inbox.page = page([item()]);
    inbox.loading = true;
    render(<PullRequestInbox view={DEFAULT_PULL_REQUEST_INBOX_VIEW} onViewChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("pages forward with the end cursor", async () => {
    inbox.page = page([item()]);
    const onViewChange = vi.fn();
    render(<PullRequestInbox view={DEFAULT_PULL_REQUEST_INBOX_VIEW} onViewChange={onViewChange} />);
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onViewChange).toHaveBeenCalledWith(
      expect.objectContaining({ after: "e", before: null })
    );
  });
});

describe("toUnifiedPatch", () => {
  it("adds file headers, using /dev/null for added and removed files", () => {
    expect(
      toUnifiedPatch({
        filename: "a.ts",
        previousFilename: null,
        status: "added",
        additions: 1,
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+x",
      })
    ).toBe("--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n");
    expect(
      toUnifiedPatch({
        filename: "new.ts",
        previousFilename: "old.ts",
        status: "renamed",
        additions: 0,
        deletions: 0,
        patch: "@@ -1 +1 @@",
      })
    ).toBe("--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n");
  });
});
