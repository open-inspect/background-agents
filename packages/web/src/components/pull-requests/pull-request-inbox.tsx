"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH,
  PULL_REQUEST_INBOX_STATES,
  PULL_REQUEST_INBOX_VIEWER,
  type PullRequestInboxItem,
  type PullRequestInboxState,
} from "@open-inspect/shared/types/pull-request-inbox";
import { CollapsedSidebarControls, useSidebarContext } from "@/components/sidebar-layout";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ErrorBanner } from "@/components/ui/error-banner";
import { ChevronDownIcon, GitPrIcon, SearchIcon, UsersIcon } from "@/components/ui/icons";
import { usePullRequestInbox } from "@/hooks/use-pull-requests";
import {
  DEFAULT_PULL_REQUEST_INBOX_VIEW,
  PULL_REQUEST_STATE_LABELS,
  buildPullRequestHref,
  formatCount,
  formatUpdatedAgo,
  pullRequestReference,
  type PullRequestInboxView,
} from "@/lib/pull-requests";
import { SEARCH_DEBOUNCE_MS } from "@/lib/search";
import { cn } from "@/lib/utils";
import {
  Avatar,
  ChecksBadge,
  DiffStat,
  PullRequestStatusTile,
  ReviewerStack,
  pullRequestStatus,
} from "./pull-request-badges";

const ANYONE = "anyone";

/**
 * The pull request inbox: a filter band over a table of pull requests across
 * the installation, newest activity first.
 */
export function PullRequestInbox({
  view,
  onViewChange,
}: {
  view: PullRequestInboxView;
  onViewChange: (view: PullRequestInboxView) => void;
}) {
  const { isOpen } = useSidebarContext();
  const { page, error, loading, validating } = usePullRequestInbox(view);
  const [searchText, setSearchText] = useState(view.q);

  // Debounce typing into the address bar; a new search starts from the first page.
  useEffect(() => {
    if (searchText.trim() === view.q.trim()) return;
    const timer = window.setTimeout(
      () => onViewChange({ ...view, q: searchText, after: null, before: null }),
      SEARCH_DEBOUNCE_MS
    );
    return () => window.clearTimeout(timer);
  }, [searchText, view, onViewChange]);

  const changeFilter = (change: Partial<PullRequestInboxView>) =>
    onViewChange({ ...view, ...change, after: null, before: null });

  const items = page?.items ?? [];
  const awaitingReviewOnly =
    view.reviewer === PULL_REQUEST_INBOX_VIEWER && !view.author && !view.q && view.state === "open";
  // Results from repositories outside the installation are dropped after the
  // search, so a page can be empty while others still hold pull requests.
  const pageable = Boolean(page && (page.hasNextPage || page.hasPreviousPage));
  // Until the current view's own page arrives, the retained page's cursors
  // belong to another query.
  const canPaginate = Boolean(page) && !loading;

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-3 px-6 pt-6 pb-4 sm:px-10">
        {!isOpen && <CollapsedSidebarControls />}
        <h1 className="text-[28px] leading-10 font-normal text-foreground">Pull Requests</h1>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-y border-border-muted bg-muted/60 px-6 py-2.5 sm:px-10">
        <label className="relative flex h-8 w-56 items-center">
          <SearchIcon className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
          <span className="sr-only">Search pull requests</span>
          <input
            type="search"
            value={searchText}
            maxLength={MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH}
            onChange={(event) =>
              setSearchText(event.target.value.slice(0, MAX_PULL_REQUEST_INBOX_SEARCH_LENGTH))
            }
            placeholder="Search or filter…"
            className="h-8 w-full rounded-full border border-border bg-input pr-3 pl-8 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-hidden"
          />
        </label>
        <PersonFilterChip
          label="Reviewer"
          value={view.reviewer}
          viewerLogin={page?.viewerLogin ?? null}
          onChange={(reviewer) => changeFilter({ reviewer })}
        />
        <PersonFilterChip
          label="Author"
          value={view.author}
          viewerLogin={page?.viewerLogin ?? null}
          onChange={(author) => changeFilter({ author })}
        />
        <StatusFilterChip value={view.state} onChange={(state) => changeFilter({ state })} />
        {validating && !loading ? (
          <span className="ml-auto text-xs text-muted-foreground" aria-live="polite">
            Refreshing…
          </span>
        ) : null}
      </div>

      {error && !page ? (
        <div className="px-6 py-4 sm:px-10">
          <ErrorBanner role="alert">
            Pull requests failed to load. The page will retry automatically, or you can refresh.
          </ErrorBanner>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading && !page ? (
          <InboxSkeleton />
        ) : items.length === 0 && page && pageable ? (
          <EmptyInbox message="No pull requests from connected repositories on this page." />
        ) : items.length === 0 && page ? (
          <EmptyInbox
            message={
              awaitingReviewOnly
                ? page.viewerLogin
                  ? "Nothing awaits your review."
                  : "Link a GitHub account to see pull requests awaiting your review."
                : "No pull requests match these filters."
            }
            action={
              awaitingReviewOnly ? (
                <button
                  type="button"
                  onClick={() => changeFilter({ reviewer: null })}
                  className="rounded-sm border border-border px-3 py-1 text-xs text-foreground hover:bg-muted"
                >
                  Show all pull requests
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSearchText("");
                    onViewChange({ ...DEFAULT_PULL_REQUEST_INBOX_VIEW, reviewer: null });
                  }}
                  className="rounded-sm border border-border px-3 py-1 text-xs text-foreground hover:bg-muted"
                >
                  Clear filters
                </button>
              )
            }
          />
        ) : items.length > 0 ? (
          <PullRequestTable items={items} />
        ) : null}
      </div>

      {page && (items.length > 0 || pageable) ? (
        <footer className="flex items-center justify-between border-t border-border-muted px-6 py-2.5 text-xs text-muted-foreground sm:px-10">
          <span>
            {formatCount(items.length)} {items.length === 1 ? "pull request" : "pull requests"} on
            this page
          </span>
          <span className="flex items-center gap-4">
            <button
              type="button"
              disabled={!canPaginate || !page.hasPreviousPage || !page.startCursor}
              onClick={() => onViewChange({ ...view, before: page.startCursor, after: null })}
              className="hover:text-foreground disabled:opacity-40"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={!canPaginate || !page.hasNextPage || !page.endCursor}
              onClick={() => onViewChange({ ...view, after: page.endCursor, before: null })}
              className="text-foreground underline-offset-4 hover:underline disabled:no-underline disabled:opacity-40"
            >
              Next
            </button>
          </span>
        </footer>
      ) : null}
    </div>
  );
}

function PullRequestTable({ items }: { items: readonly PullRequestInboxItem[] }) {
  return (
    <table className="w-full table-fixed border-collapse text-left">
      <thead className="sticky top-0 z-10 bg-background">
        <tr className="border-b border-border-muted text-xs text-muted-foreground">
          <th scope="col" className="w-20 py-2 pl-6 font-normal sm:w-28 sm:pl-10">
            Author
          </th>
          <th scope="col" className="py-2 font-normal">
            Pull Request <span aria-hidden="true">↓</span>
          </th>
          <th scope="col" className="hidden w-36 py-2 font-normal md:table-cell">
            Reviewers
          </th>
          <th scope="col" className="w-40 py-2 pr-6 text-right font-normal sm:pr-10">
            Checks
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <PullRequestRow key={item.id} item={item} />
        ))}
      </tbody>
    </table>
  );
}

function PullRequestRow({ item }: { item: PullRequestInboxItem }) {
  const href = buildPullRequestHref(item.repoOwner, item.repoName, item.number);
  return (
    <tr className="group relative border-b border-border-muted hover:bg-muted/50">
      <td className="py-2.5 pl-6 sm:pl-10">
        <Avatar actor={item.author} size={28} />
      </td>
      <td className="min-w-0 py-2.5 pr-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <PullRequestStatusTile status={pullRequestStatus(item)} />
          <div className="min-w-0">
            <Link
              href={href}
              className="block truncate text-sm text-foreground after:absolute after:inset-0 focus-visible:outline-hidden"
            >
              {item.title}
            </Link>
            <div className="flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
              <span className="underline decoration-border underline-offset-2">
                {pullRequestReference(item.repoName, item.number)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {formatCount(item.changedFiles)} {item.changedFiles === 1 ? "file" : "files"}
              </span>
              <span aria-hidden="true">·</span>
              <DiffStat additions={item.additions} deletions={item.deletions} />
              {item.commentCount > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {formatCount(item.commentCount)}{" "}
                    {item.commentCount === 1 ? "comment" : "comments"}
                  </span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <span>Updated {formatUpdatedAgo(item.updatedAt)}</span>
            </div>
          </div>
        </div>
      </td>
      <td className="hidden py-2.5 md:table-cell">
        <ReviewerStack reviewers={item.reviewers} />
      </td>
      <td className="py-2.5 pr-6 text-right sm:pr-10">
        <ChecksBadge state={item.checks} />
      </td>
    </tr>
  );
}

function FilterChip({
  icon,
  label,
  value,
  children,
}: {
  icon: ReactNode;
  label: string;
  value: string | null;
  children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
          value
            ? "border-border bg-background text-foreground"
            : "border-border text-foreground hover:bg-background"
        )}
      >
        {icon}
        <span>{label}</span>
        {value ? (
          <>
            <span className="text-muted-foreground">:</span>
            <span className="font-medium">{value}</span>
          </>
        ) : null}
        <ChevronDownIcon className="size-3 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function PersonFilterChip({
  label,
  value,
  viewerLogin,
  onChange,
}: {
  label: string;
  value: string | null;
  viewerLogin: string | null;
  onChange: (value: string | null) => void;
}) {
  const display = value === PULL_REQUEST_INBOX_VIEWER ? "You" : value;
  return (
    <FilterChip icon={<UsersIcon className="size-3.5" />} label={label} value={display}>
      <DropdownMenuRadioGroup
        value={value ?? ANYONE}
        onValueChange={(next) => onChange(next === ANYONE ? null : next)}
      >
        <DropdownMenuRadioItem value={PULL_REQUEST_INBOX_VIEWER}>
          You{viewerLogin ? ` (${viewerLogin})` : ""}
        </DropdownMenuRadioItem>
        <DropdownMenuRadioItem value={ANYONE}>Anyone</DropdownMenuRadioItem>
        {value && value !== PULL_REQUEST_INBOX_VIEWER ? (
          <DropdownMenuRadioItem value={value}>{value}</DropdownMenuRadioItem>
        ) : null}
      </DropdownMenuRadioGroup>
    </FilterChip>
  );
}

function StatusFilterChip({
  value,
  onChange,
}: {
  value: PullRequestInboxState;
  onChange: (value: PullRequestInboxState) => void;
}) {
  return (
    <FilterChip
      icon={<GitPrIcon className="size-3.5" />}
      label="Status"
      value={PULL_REQUEST_STATE_LABELS[value]}
    >
      <DropdownMenuRadioGroup
        value={value}
        onValueChange={(next) => {
          const state = PULL_REQUEST_INBOX_STATES.find((candidate) => candidate === next);
          if (state) onChange(state);
        }}
      >
        {PULL_REQUEST_INBOX_STATES.map((state) => (
          <DropdownMenuRadioItem key={state} value={state}>
            {PULL_REQUEST_STATE_LABELS[state]}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </FilterChip>
  );
}

function EmptyInbox({ message, action }: { message: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <GitPrIcon className="size-10 text-muted-foreground" />
      <p className="text-sm text-foreground">{message}</p>
      {action}
    </div>
  );
}

const SKELETON_TITLE_WIDTHS = ["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5", "w-1/2"];

function InboxSkeleton() {
  return (
    <div aria-hidden="true" className="animate-pulse motion-reduce:animate-none">
      {SKELETON_TITLE_WIDTHS.map((width, index) => (
        <div
          key={index}
          className="flex items-center gap-4 border-b border-border-muted px-6 py-3 sm:px-10"
        >
          <div className="size-7 rounded-full bg-muted" />
          <div className="flex-1 space-y-1.5">
            <div className={cn("h-3.5 rounded bg-muted", width)} />
            <div className="h-2.5 w-1/3 rounded bg-muted" />
          </div>
          <div className="h-5 w-24 rounded-full bg-muted" />
        </div>
      ))}
    </div>
  );
}
