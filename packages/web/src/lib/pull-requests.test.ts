import { describe, expect, it } from "vitest";
import {
  buildPullRequestApiPath,
  buildPullRequestHref,
  buildPullRequestInboxApiPath,
  buildPullRequestInboxSearch,
  DEFAULT_PULL_REQUEST_INBOX_VIEW,
  formatUpdatedAgo,
  parsePullRequestInboxView,
} from "./pull-requests";

describe("pull request inbox view", () => {
  it("defaults to open pull requests awaiting the viewer", () => {
    expect(parsePullRequestInboxView(new URLSearchParams())).toEqual(
      DEFAULT_PULL_REQUEST_INBOX_VIEW
    );
    expect(buildPullRequestInboxSearch(DEFAULT_PULL_REQUEST_INBOX_VIEW)).toBe("");
  });

  it("round-trips filters through the address bar", () => {
    const view = parsePullRequestInboxView(
      new URLSearchParams("state=merged&reviewer=any&author=octocat&q=login&after=abc")
    );
    expect(view).toEqual({
      state: "merged",
      reviewer: null,
      author: "octocat",
      q: "login",
      after: "abc",
      before: null,
    });
    expect(buildPullRequestInboxSearch(view)).toBe(
      "state=merged&reviewer=any&author=octocat&q=login&after=abc"
    );
  });

  it("ignores invalid states and logins", () => {
    expect(
      parsePullRequestInboxView(new URLSearchParams("state=weird&author=bad%20login"))
    ).toMatchObject({ state: "open", author: null });
  });

  it("sends the viewer filter to the API but never the 'any' marker", () => {
    expect(buildPullRequestInboxApiPath(DEFAULT_PULL_REQUEST_INBOX_VIEW)).toBe(
      "/api/pull-requests?state=open&reviewer=me"
    );
    expect(
      buildPullRequestInboxApiPath({ ...DEFAULT_PULL_REQUEST_INBOX_VIEW, reviewer: null })
    ).toBe("/api/pull-requests?state=open");
  });
});

describe("pull request paths", () => {
  it("encodes a nested owner as one segment", () => {
    expect(buildPullRequestHref("group/sub", "app", 7)).toBe("/pull-requests/group%2Fsub/app/7");
    expect(buildPullRequestApiPath("acme", "app", 7)).toBe("/api/pull-requests/acme/app/7");
  });
});

describe("formatUpdatedAgo", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  it("reads like Inspect's row metadata", () => {
    expect(formatUpdatedAgo("2026-12-08T11:59:30Z", now)).toBe("now");
    expect(formatUpdatedAgo("2026-12-08T11:52:00Z", now)).toBe("8m ago");
    expect(formatUpdatedAgo("2026-12-08T09:00:00Z", now)).toBe("3h ago");
    expect(formatUpdatedAgo("2026-12-06T12:00:00Z", now)).toBe("2d ago");
  });
});
