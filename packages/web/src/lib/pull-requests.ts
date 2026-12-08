import {
  MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH,
  PULL_REQUEST_INBOX_STATES,
  PULL_REQUEST_INBOX_VIEWER,
  isScmLogin,
  type PullRequestInboxState,
} from "@open-inspect/shared/types/pull-request-inbox";

export const PULL_REQUESTS_PATH = "/pull-requests";

/** The `reviewer` value that clears the default "awaiting my review" filter. */
export const ANY_REVIEWER = "any";

export interface PullRequestInboxView {
  state: PullRequestInboxState;
  /** A login, `me`, or null for anyone. */
  reviewer: string | null;
  /** A login, `me`, or null for anyone. */
  author: string | null;
  q: string;
  after: string | null;
  before: string | null;
}

/** With no filters in the address, the inbox shows open pull requests awaiting the viewer. */
export const DEFAULT_PULL_REQUEST_INBOX_VIEW: PullRequestInboxView = {
  state: "open",
  reviewer: PULL_REQUEST_INBOX_VIEWER,
  author: null,
  q: "",
  after: null,
  before: null,
};

export const PULL_REQUEST_STATE_LABELS: Record<PullRequestInboxState, string> = {
  open: "Open",
  closed: "Closed",
  merged: "Merged",
  all: "All",
};

function parseLogin(value: string | null): string | null {
  if (!value) return null;
  return value === PULL_REQUEST_INBOX_VIEWER || isScmLogin(value) ? value : null;
}

export function parsePullRequestInboxView(params: URLSearchParams): PullRequestInboxView {
  const state = params.get("state");
  const reviewer = params.get("reviewer");
  return {
    state: PULL_REQUEST_INBOX_STATES.find((candidate) => candidate === state) ?? "open",
    reviewer:
      reviewer === null
        ? DEFAULT_PULL_REQUEST_INBOX_VIEW.reviewer
        : reviewer === ANY_REVIEWER
          ? null
          : parseLogin(reviewer),
    author: parseLogin(params.get("author")),
    q: (params.get("q") ?? "").slice(0, MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH),
    after: params.get("after"),
    before: params.get("before"),
  };
}

/** The address-bar query for a view, leaving defaults out. */
export function buildPullRequestInboxSearch(view: PullRequestInboxView): string {
  const params = new URLSearchParams();
  if (view.state !== DEFAULT_PULL_REQUEST_INBOX_VIEW.state) params.set("state", view.state);
  if (view.reviewer !== DEFAULT_PULL_REQUEST_INBOX_VIEW.reviewer) {
    params.set("reviewer", view.reviewer ?? ANY_REVIEWER);
  }
  if (view.author) params.set("author", view.author);
  if (view.q.trim()) params.set("q", view.q.trim());
  if (view.after) params.set("after", view.after);
  else if (view.before) params.set("before", view.before);
  return params.toString();
}

/** The web API path that loads a view. */
export function buildPullRequestInboxApiPath(view: PullRequestInboxView): string {
  const params = new URLSearchParams({ state: view.state });
  if (view.reviewer) params.set("reviewer", view.reviewer);
  if (view.author) params.set("author", view.author);
  if (view.q.trim()) params.set("q", view.q.trim());
  if (view.after) params.set("after", view.after);
  else if (view.before) params.set("before", view.before);
  return `/api/pull-requests?${params.toString()}`;
}

/** Owners can nest (`group/subgroup`), so each identity part is one encoded segment. */
function pullRequestSegments(owner: string, name: string, number: number): string {
  return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${number}`;
}

export function buildPullRequestHref(owner: string, name: string, number: number): string {
  return `${PULL_REQUESTS_PATH}/${pullRequestSegments(owner, name, number)}`;
}

export function buildPullRequestApiPath(owner: string, name: string, number: number): string {
  return `/api/pull-requests/${pullRequestSegments(owner, name, number)}`;
}

/** `repo#123`, the short reference Inspect and GitHub show under a title. */
export function pullRequestReference(repoName: string, number: number): string {
  return `${repoName}#${number}`;
}

/** Thousands separators, matching GitHub's diff stats. */
export function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

/** "Updated 5m ago" style relative time for an ISO timestamp. */
export function formatUpdatedAgo(iso: string, now = Date.now()): string {
  const diffMs = now - Date.parse(iso);
  if (!Number.isFinite(diffMs)) return "";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
