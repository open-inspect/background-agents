import type {
  PullRequestActor,
  PullRequestChecksState,
  PullRequestInboxItem,
  PullRequestReviewer,
  PullRequestReviewerState,
} from "@open-inspect/shared/types/pull-request-inbox";
import {
  CheckIcon,
  ClockIcon,
  ErrorIcon,
  GitHubIcon,
  GitMergeIcon,
  GitPrClosedIcon,
  GitPrDraftIcon,
  GitPrIcon,
} from "@/components/ui/icons";
import { formatCount } from "@/lib/pull-requests";
import { cn } from "@/lib/utils";

const CHECKS_BADGE: Record<
  PullRequestChecksState,
  { label: string; className: string; Icon: (props: { className?: string }) => React.JSX.Element }
> = {
  success: { label: "Checks passed", className: "bg-success text-white", Icon: CheckIcon },
  failure: { label: "Checks failed", className: "bg-destructive text-white", Icon: ErrorIcon },
  pending: { label: "Checks pending", className: "bg-muted text-foreground", Icon: ClockIcon },
};

/** The rolled-up check state as a pill; nothing when the head commit has no checks. */
export function ChecksBadge({
  state,
  className,
}: {
  state: PullRequestChecksState | null;
  className?: string;
}) {
  if (!state) return <span className="text-sm text-muted-foreground">—</span>;
  const { label, className: tone, Icon } = CHECKS_BADGE[state];
  return (
    <span
      className={cn(
        "inline-flex h-[22px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-xs",
        tone,
        className
      )}
      data-testid={`checks-${state}`}
    >
      <Icon className="size-3" />
      {label}
    </span>
  );
}

type PullRequestStatus = "open" | "draft" | "merged" | "closed";

export function pullRequestStatus(
  pullRequest: Pick<PullRequestInboxItem, "state" | "isDraft">
): PullRequestStatus {
  if (pullRequest.state === "open") return pullRequest.isDraft ? "draft" : "open";
  return pullRequest.state;
}

const STATUS_ICONS: Record<
  PullRequestStatus,
  (props: { className?: string }) => React.JSX.Element
> = {
  open: GitPrIcon,
  draft: GitPrDraftIcon,
  merged: GitMergeIcon,
  closed: GitPrClosedIcon,
};

/** GitHub's state colors, on a tinted square beside the title. */
const STATUS_TILE: Record<PullRequestStatus, string> = {
  open: "bg-[#1f883d]/12 text-[#1f883d] dark:text-[#3fb950]",
  draft: "bg-muted text-muted-foreground",
  merged: "bg-[#8250df]/12 text-[#8250df] dark:text-[#a371f7]",
  closed: "bg-[#cf222e]/12 text-[#cf222e] dark:text-[#f85149]",
};

const STATUS_LABELS: Record<PullRequestStatus, string> = {
  open: "Ready for review",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

export function PullRequestStatusTile({ status }: { status: PullRequestStatus }) {
  const Icon = STATUS_ICONS[status];
  return (
    <span
      className={cn(
        "flex size-[22px] shrink-0 items-center justify-center rounded-sm",
        STATUS_TILE[status]
      )}
      title={STATUS_LABELS[status]}
      aria-label={STATUS_LABELS[status]}
      data-testid={`pr-status-${status}`}
    >
      <Icon className="size-3.5" />
    </span>
  );
}

/** The detail sidebar's status pill: a GitHub mark and the state in words. */
export function PullRequestStatusPill({ status }: { status: PullRequestStatus }) {
  return (
    <span
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-sm",
        STATUS_TILE[status]
      )}
    >
      <GitHubIcon className="size-4" />
      {STATUS_LABELS[status]}
    </span>
  );
}

export function Avatar({
  actor,
  size = 28,
  className,
}: {
  actor: Pick<PullRequestActor, "login" | "avatarUrl"> | null;
  size?: number;
  className?: string;
}) {
  const initial = actor?.login.charAt(0).toUpperCase() ?? "?";
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-xs text-muted-foreground",
        className
      )}
      style={{ width: size, height: size }}
      title={actor?.login}
    >
      {actor?.avatarUrl ? (
        <img src={actor.avatarUrl} alt="" className="size-full object-cover" />
      ) : (
        initial
      )}
    </span>
  );
}

/** Ring color for a reviewer's verdict, so the stack reads at a glance. */
const REVIEWER_RING: Record<PullRequestReviewerState, string> = {
  approved: "ring-success",
  changes_requested: "ring-destructive",
  commented: "ring-border",
  dismissed: "ring-border",
  pending: "ring-border",
  requested: "ring-warning",
};

export const REVIEWER_STATE_LABELS: Record<PullRequestReviewerState, string> = {
  approved: "Approved",
  changes_requested: "Requested changes",
  commented: "Commented",
  dismissed: "Review dismissed",
  pending: "Review pending",
  requested: "Review requested",
};

const MAX_STACKED_REVIEWERS = 3;

/** Overlapping reviewer avatars with a "+N" for the rest. */
export function ReviewerStack({ reviewers }: { reviewers: readonly PullRequestReviewer[] }) {
  if (reviewers.length === 0) return <span className="text-sm text-muted-foreground">—</span>;
  const shown = reviewers.slice(0, MAX_STACKED_REVIEWERS);
  const hidden = reviewers.length - shown.length;
  return (
    <span
      className="flex items-center -space-x-1.5"
      aria-label={reviewers
        .map((reviewer) => `${reviewer.login}: ${REVIEWER_STATE_LABELS[reviewer.state]}`)
        .join(", ")}
    >
      {shown.map((reviewer) => (
        <span
          key={reviewer.login}
          title={`${reviewer.login} · ${REVIEWER_STATE_LABELS[reviewer.state]}`}
          className={cn("rounded-full ring-2", REVIEWER_RING[reviewer.state])}
        >
          <Avatar actor={reviewer} size={24} className="border-2 border-background" />
        </span>
      ))}
      {hidden > 0 ? (
        <span className="flex size-6 items-center justify-center rounded-full bg-muted text-[10px] text-muted-foreground ring-2 ring-background">
          +{hidden}
        </span>
      ) : null}
    </span>
  );
}

/** `+12 −3` in monospace, green and red. */
export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="font-mono text-xs">
      <span className="text-success">+{formatCount(additions)}</span>{" "}
      <span className="text-destructive">−{formatCount(deletions)}</span>
    </span>
  );
}
