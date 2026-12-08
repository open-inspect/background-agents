"use client";

import { useState } from "react";
import Link from "next/link";
import type {
  PullRequestCheck,
  PullRequestDetail,
  PullRequestTimelineItem,
} from "@open-inspect/shared/types/pull-request-inbox";
import { SafeMarkdown } from "@/components/safe-markdown";
import { CollapsedSidebarControls, useSidebarContext } from "@/components/sidebar-layout";
import { ErrorBanner } from "@/components/ui/error-banner";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ErrorIcon,
  GitPrIcon,
  LinkIcon,
} from "@/components/ui/icons";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePullRequestDetail } from "@/hooks/use-pull-requests";
import {
  PULL_REQUESTS_PATH,
  formatCount,
  formatUpdatedAgo,
  pullRequestReference,
} from "@/lib/pull-requests";
import { cn } from "@/lib/utils";
import {
  Avatar,
  ChecksBadge,
  DiffStat,
  PullRequestStatusPill,
  REVIEWER_STATE_LABELS,
  pullRequestStatus,
} from "./pull-request-badges";
import { PullRequestFiles } from "./pull-request-files";

const TABS = ["overview", "commits", "files"] as const;
type DetailTab = (typeof TABS)[number];

/** A pull request's page: header, then Overview, Commits and Files tabs. */
export function PullRequestDetailView({
  owner,
  name,
  number,
}: {
  owner: string;
  name: string;
  number: number;
}) {
  const { isOpen } = useSidebarContext();
  const { pullRequest, error, loading } = usePullRequestDetail(owner, name, number);
  const [tab, setTab] = useState<DetailTab>("overview");

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        const next = TABS.find((candidate) => candidate === value);
        if (next) setTab(next);
      }}
      className="flex h-full flex-col"
    >
      <header className="flex min-w-0 items-center gap-2 border-b border-border-muted px-4 py-2.5">
        {!isOpen && <CollapsedSidebarControls />}
        <Link
          href={PULL_REQUESTS_PATH}
          className="flex shrink-0 items-center gap-1.5 text-sm text-foreground hover:underline"
        >
          <GitPrIcon className="size-3.5" />
          Pull Requests
        </Link>
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 truncate text-sm font-normal text-foreground">
          {pullRequest?.title ?? `${name}#${number}`}
        </h1>
        {pullRequest ? (
          <a
            href={pullRequest.url}
            target="_blank"
            rel="noreferrer"
            className="shrink-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {pullRequestReference(pullRequest.repoName, pullRequest.number)}
          </a>
        ) : null}
        <div className="ml-auto shrink-0">
          {pullRequest ? (
            <a
              href={pullRequest.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1.5 rounded-sm border border-border px-2.5 text-xs text-foreground hover:bg-muted"
            >
              <LinkIcon className="size-3" />
              Open on GitHub
            </a>
          ) : null}
        </div>
      </header>

      <div className="border-b border-border-muted px-3 py-1.5">
        <TabsList aria-label="Pull request views" className="gap-1 border-b-0">
          <DetailTabTrigger value="overview">Overview</DetailTabTrigger>
          <DetailTabTrigger value="commits" count={pullRequest?.commitCount}>
            Commits
          </DetailTabTrigger>
          <DetailTabTrigger value="files" count={pullRequest?.changedFiles}>
            Files
          </DetailTabTrigger>
        </TabsList>
      </div>

      {error && !pullRequest ? (
        <div className="p-6">
          <ErrorBanner role="alert">
            This pull request failed to load. It may not exist, or the GitHub App may not reach its
            repository.
          </ErrorBanner>
        </div>
      ) : loading && !pullRequest ? (
        <p className="p-6 text-sm text-muted-foreground">Loading pull request…</p>
      ) : pullRequest ? (
        <>
          <TabsContent value="overview" className="min-h-0 flex-1 overflow-y-auto">
            <Overview pullRequest={pullRequest} />
          </TabsContent>
          <TabsContent value="commits" className="min-h-0 flex-1 overflow-y-auto">
            <Commits pullRequest={pullRequest} />
          </TabsContent>
          <TabsContent value="files" className="flex min-h-0 flex-1 flex-col">
            {tab === "files" ? (
              <PullRequestFiles
                pullRequestId={pullRequest.id}
                owner={owner}
                name={name}
                number={number}
              />
            ) : null}
          </TabsContent>
        </>
      ) : null}
    </Tabs>
  );
}

function DetailTabTrigger({
  value,
  count,
  children,
}: {
  value: DetailTab;
  count?: number;
  children: string;
}) {
  return (
    <TabsTrigger
      value={value}
      className="min-h-0 flex-none gap-1.5 rounded-sm border-b-0 px-2.5 py-1 text-sm font-normal data-[state=active]:bg-muted data-[state=inactive]:hover:bg-muted/60"
    >
      {children}
      {count !== undefined ? (
        <span className="rounded-sm bg-muted px-1 text-[10px] text-muted-foreground">
          {formatCount(count)}
        </span>
      ) : null}
    </TabsTrigger>
  );
}

/** Headings at body scale, as GitHub-flavored descriptions read in Inspect's overview. */
const COMPACT_MARKDOWN =
  "prose-headings:mt-4 prose-headings:mb-1 prose-headings:text-base prose-headings:font-semibold prose-p:my-1.5 prose-ul:my-1.5";

/** Description longer than this many characters starts collapsed behind "Read more". */
const COLLAPSED_BODY_LENGTH = 1200;

function Overview({ pullRequest }: { pullRequest: PullRequestDetail }) {
  const [expanded, setExpanded] = useState(false);
  // Derived from the current body, so a refresh that shortens it never leaves it clipped.
  const collapsible = pullRequest.body.length > COLLAPSED_BODY_LENGTH;
  const collapsed = collapsible && !expanded;
  const status = pullRequestStatus(pullRequest);
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-8 px-6 py-5 md:flex-row md:gap-10">
      <div className="min-w-0 flex-1">
        <div className="mb-3 flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
          <Avatar actor={pullRequest.author} size={16} />
          <span className="text-foreground">@{pullRequest.author?.login ?? "ghost"}</span>
          <span>
            {pullRequest.baseBranch} ← {pullRequest.headBranch}
          </span>
        </div>

        {pullRequest.body.trim() ? (
          <div className="relative">
            <div className={cn(collapsed && "max-h-72 overflow-hidden")}>
              <SafeMarkdown
                content={pullRequest.body}
                linkMode="externalOnly"
                className={COMPACT_MARKDOWN}
              />
            </div>
            {collapsed ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-linear-to-t from-background" />
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No description provided.</p>
        )}
        {collapsible ? (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="mt-2 flex items-center gap-1 text-sm text-foreground hover:underline"
          >
            <ChevronDownIcon className={cn("size-3.5", !collapsed && "rotate-180")} />
            {collapsed ? "Read more" : "Show less"}
          </button>
        ) : null}

        <h2 className="mt-6 mb-3 text-sm text-muted-foreground">Activity</h2>
        <ol className="space-y-5">
          <li className="flex items-center gap-2 text-sm">
            <Avatar actor={pullRequest.author} size={20} />
            <span className="text-foreground">{pullRequest.author?.login ?? "ghost"}</span>
            <span className="text-muted-foreground">opened this Pull Request</span>
            <TimeAgo iso={pullRequest.createdAt} />
          </li>
          {pullRequest.timeline.map((item) => (
            <TimelineEntry key={item.id} item={item} />
          ))}
          {pullRequest.mergedAt ? (
            <li className="flex items-center gap-2 text-sm text-muted-foreground">
              <span className="text-[#8250df]">Merged</span>
              <TimeAgo iso={pullRequest.mergedAt} />
            </li>
          ) : pullRequest.closedAt ? (
            <li className="flex items-center gap-2 text-sm text-muted-foreground">
              Closed <TimeAgo iso={pullRequest.closedAt} />
            </li>
          ) : null}
        </ol>
      </div>

      <aside className="w-full shrink-0 space-y-5 border-t border-border-muted pt-5 text-sm md:w-64 md:border-t-0 md:pt-0">
        <section>
          <h2 className="mb-2 text-muted-foreground">Status</h2>
          <PullRequestStatusPill status={status} />
        </section>
        <section>
          <h2 className="mb-2 text-muted-foreground">Reviewers</h2>
          {pullRequest.reviewers.length === 0 ? (
            <p className="text-muted-foreground">None yet</p>
          ) : (
            <ul className="space-y-1.5">
              {pullRequest.reviewers.map((reviewer) => (
                <li key={reviewer.login} className="flex items-center gap-2">
                  <Avatar actor={reviewer} size={18} />
                  <span className="min-w-0 flex-1 truncate underline decoration-border underline-offset-2">
                    {reviewer.login}
                  </span>
                  <span
                    className={cn(
                      "text-xs",
                      reviewer.state === "approved" && "text-success",
                      reviewer.state === "changes_requested" && "text-destructive",
                      !["approved", "changes_requested"].includes(reviewer.state) &&
                        "text-muted-foreground"
                    )}
                    title={REVIEWER_STATE_LABELS[reviewer.state]}
                  >
                    {REVIEWER_STATE_LABELS[reviewer.state]}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h2 className="mb-2 text-muted-foreground">Checks</h2>
          <ChecksSummary state={pullRequest.checks} checks={pullRequest.checkRuns} />
        </section>
        <section>
          <h2 className="mb-1 text-muted-foreground">
            {formatCount(pullRequest.changedFiles)}{" "}
            {pullRequest.changedFiles === 1 ? "file" : "files"} changed
          </h2>
          <DiffStat additions={pullRequest.additions} deletions={pullRequest.deletions} />
        </section>
      </aside>
    </div>
  );
}

function ChecksSummary({
  state,
  checks,
}: {
  state: PullRequestDetail["checks"];
  checks: readonly PullRequestCheck[];
}) {
  const [open, setOpen] = useState(state === "failure");
  if (!state) return <p className="text-muted-foreground">No checks</p>;
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="inline-flex items-center gap-1"
      >
        <ChecksBadge state={state} />
        <ChevronDownIcon className={cn("size-3 text-muted-foreground", open && "rotate-180")} />
      </button>
      {open ? (
        <ul className="mt-2 space-y-1">
          {checks.map((check, index) => (
            <li key={`${check.name}-${index}`} className="flex items-center gap-1.5 text-xs">
              <CheckStateIcon state={check.state} />
              {check.url ? (
                <a
                  href={check.url}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 truncate text-foreground hover:underline"
                  title={check.description ?? check.name}
                >
                  {check.name}
                </a>
              ) : (
                <span className="min-w-0 truncate" title={check.description ?? check.name}>
                  {check.name}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function CheckStateIcon({ state }: { state: PullRequestCheck["state"] }) {
  if (state === "success") return <CheckIcon className="size-3 shrink-0 text-success" />;
  if (state === "failure") return <ErrorIcon className="size-3 shrink-0 text-destructive" />;
  if (state === "pending") return <ClockIcon className="size-3 shrink-0 text-warning" />;
  return <span className="size-3 shrink-0 rounded-full border border-border" />;
}

const REVIEW_VERBS: Record<string, string> = {
  approved: "approved",
  changes_requested: "requested changes",
  commented: "reviewed",
  dismissed: "reviewed (dismissed)",
};

function TimelineEntry({ item }: { item: PullRequestTimelineItem }) {
  const verb =
    item.kind === "comment" ? "commented" : (REVIEW_VERBS[item.reviewState ?? ""] ?? "reviewed");
  return (
    <li>
      <div className="flex items-center gap-2 text-sm">
        <Avatar actor={item.author} size={20} />
        <span className="text-foreground">{item.author?.login ?? "ghost"}</span>
        <span
          className={cn(
            "text-muted-foreground",
            item.reviewState === "approved" && "text-success",
            item.reviewState === "changes_requested" && "text-destructive"
          )}
        >
          {verb}
        </span>
        <TimeAgo iso={item.createdAt} />
        {item.inlineCommentCount > 0 && item.url ? (
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className="ml-auto text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            {formatCount(item.inlineCommentCount)}{" "}
            {item.inlineCommentCount === 1 ? "comment" : "comments"}
          </a>
        ) : null}
      </div>
      {item.body.trim() ? (
        <div className="mt-1.5 ml-7">
          <SafeMarkdown content={item.body} linkMode="externalOnly" className={COMPACT_MARKDOWN} />
        </div>
      ) : null}
    </li>
  );
}

function Commits({ pullRequest }: { pullRequest: PullRequestDetail }) {
  if (pullRequest.commits.length === 0) {
    return <p className="p-6 text-sm text-muted-foreground">No commits.</p>;
  }
  return (
    <div className="mx-auto max-w-4xl px-6 py-5">
      <ol className="divide-y divide-border-muted rounded-md border border-border-muted">
        {pullRequest.commits.map((commit) => (
          <li key={commit.sha} className="flex items-center gap-3 px-3 py-2.5">
            <Avatar actor={commit.author} size={20} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-foreground">{commit.headline}</p>
              <p className="text-xs text-muted-foreground">
                {commit.author?.login ?? commit.authorName ?? "unknown"} committed{" "}
                {formatUpdatedAgo(commit.committedAt)}
              </p>
            </div>
            <a
              href={commit.url}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 font-mono text-xs text-muted-foreground hover:text-foreground"
            >
              {commit.sha.slice(0, 7)}
            </a>
          </li>
        ))}
      </ol>
      {pullRequest.commitCount > pullRequest.commits.length ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Showing the first {pullRequest.commits.length} of {formatCount(pullRequest.commitCount)}{" "}
          commits.{" "}
          <a
            href={`${pullRequest.url}/commits`}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            See all on GitHub
          </a>
        </p>
      ) : null}
    </div>
  );
}

function TimeAgo({ iso }: { iso: string }) {
  return (
    <time
      dateTime={iso}
      title={new Date(iso).toLocaleString()}
      className="text-xs text-muted-foreground underline decoration-border underline-offset-2"
    >
      {formatUpdatedAgo(iso)}
    </time>
  );
}
