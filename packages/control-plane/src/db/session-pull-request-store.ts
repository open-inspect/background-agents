import type { PullRequestSummary } from "@open-inspect/shared/types/sessions";
import type { PullRequestLifecycleState } from "@open-inspect/shared/types/artifacts";
import { z } from "zod";
import type { PullRequestSignal } from "@open-inspect/shared/triggers";
import type {
  PullRequestCiState,
  PullRequestReviewState,
} from "@open-inspect/shared/types/artifacts";
import {
  aggregateCiState,
  aggregateReviewState,
  applyCiSignal,
  applyReviewSignal,
  type CiSuiteEntry,
  type ReviewsByReviewer,
} from "./pull-request-signal-state";
import type { SqlDatabase } from "./sql-database";

/** Optimistic-write attempts for concurrent signal webhooks on one PR. */
const SIGNAL_WRITE_MAX_ATTEMPTS = 3;

export interface AppliedPullRequestSignals {
  ciState: PullRequestCiState | null;
  reviewState: PullRequestReviewState | null;
  /** True when the aggregate ci or review state differs from before. */
  changed: boolean;
}

const signalRowSchema = z.object({
  head_sha: z.string().nullable(),
  ci_state: z.enum(["running", "passed", "failed"]).nullable(),
  ci_head_sha: z.string().nullable(),
  ci_suites_json: z.string().nullable(),
  review_state: z.enum(["approved", "changes_requested"]).nullable(),
  reviews_json: z.string().nullable(),
});

function parseJsonMap<T>(raw: string | null): Record<string, T> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

/**
 * One session's pull request as stored in D1 — the queryable authority record
 * for PR lifecycle tracking (design §4). Mirrors the session_pull_requests
 * table; the DO `pr` artifact is a live-view mirror of this record.
 */
export interface SessionPullRequestRecord {
  /** Matches the DO artifact id (primary key). */
  artifactId: string;
  sessionId: string;
  /** Stable provider repo id (canonical identity); null on legacy rows. */
  repositoryExternalId: string | null;
  /** Mutable lookup/display; refreshed when a rename/transfer is detected. */
  repoOwner: string;
  repoName: string;
  prNumber: number;
  url: string;
  lifecycleState: PullRequestLifecycleState;
  isDraft: boolean;
  headBranch: string;
  baseBranch: string;
  headSha: string | null;
  /** Provider's created_at (epoch ms) — analytics cohort bucketing. */
  providerCreatedAt: number | null;
  /** Provider's updated_at (epoch ms) — the monotonic guard source. */
  providerUpdatedAt: number | null;
  /** Provider's merged_at (epoch ms); null unless lifecycleState is merged. */
  mergedAt: number | null;
  /** Provider's closed_at (epoch ms); null while the PR is open. */
  closedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertResult {
  /**
   * False when the monotonic guard rejected a stale write (the stored
   * provider_updated_at is newer than the incoming one).
   */
  applied: boolean;
}

const sessionPullRequestRowSchema = z.object({
  artifact_id: z.string(),
  session_id: z.string(),
  repository_external_id: z.string().nullable(),
  repo_owner: z.string(),
  repo_name: z.string(),
  pr_number: z.number(),
  url: z.string(),
  lifecycle_state: z.enum(["open", "closed", "merged"]),
  is_draft: z.union([z.literal(0), z.literal(1)]),
  head_branch: z.string(),
  base_branch: z.string(),
  head_sha: z.string().nullable(),
  provider_created_at: z.number().nullable(),
  provider_updated_at: z.number().nullable(),
  merged_at: z.number().nullable(),
  closed_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

interface SummaryRow {
  session_id: string;
  total: number;
  open: number;
  draft: number;
  merged: number;
  closed: number;
}

function toRecord(row: z.infer<typeof sessionPullRequestRowSchema>): SessionPullRequestRecord {
  return {
    artifactId: row.artifact_id,
    sessionId: row.session_id,
    repositoryExternalId: row.repository_external_id,
    repoOwner: row.repo_owner,
    repoName: row.repo_name,
    prNumber: row.pr_number,
    url: row.url,
    lifecycleState: row.lifecycle_state,
    isDraft: row.is_draft === 1,
    headBranch: row.head_branch,
    baseBranch: row.base_branch,
    headSha: row.head_sha,
    providerCreatedAt: row.provider_created_at,
    providerUpdatedAt: row.provider_updated_at,
    mergedAt: row.merged_at,
    closedAt: row.closed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function decodeSessionPullRequest(row: unknown): SessionPullRequestRecord {
  return toRecord(sessionPullRequestRowSchema.parse(row));
}

/**
 * D1 store for session_pull_requests. Every write path (creation, webhook,
 * read-through) funnels into the same plain upsert; ordering safety comes from
 * the SQL-side monotonic guard, not from claims or fencing (design §2.6).
 */
export class SessionPullRequestStore {
  constructor(private readonly db: SqlDatabase) {}

  /**
   * Insert the record, or update it in place when it already exists (by
   * artifact id). The update is guarded: a write whose providerUpdatedAt is
   * strictly older than the stored one is rejected, so an out-of-order
   * webhook cannot regress state. Writes without a timestamp on either side
   * are treated as authoritative (creation and read-through set one; a
   * missing value must not wedge the record).
   *
   * A conflicting row for the same PR identity under a *different* artifact
   * id violates the unique identity index and throws — one record per PR.
   */
  async upsert(record: SessionPullRequestRecord): Promise<UpsertResult> {
    const result = await this.db
      .prepare(
        `INSERT INTO session_pull_requests (
           artifact_id, session_id, repository_external_id, repo_owner, repo_name,
           pr_number, url, lifecycle_state, is_draft, head_branch, base_branch,
           head_sha, provider_created_at, provider_updated_at, merged_at, closed_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (artifact_id) DO UPDATE SET
           repository_external_id = excluded.repository_external_id,
           repo_owner = excluded.repo_owner,
           repo_name = excluded.repo_name,
           pr_number = excluded.pr_number,
           url = excluded.url,
           lifecycle_state = excluded.lifecycle_state,
           is_draft = excluded.is_draft,
           head_branch = excluded.head_branch,
           base_branch = excluded.base_branch,
           -- A new head invalidates CI; reviews stay until GitHub dismisses them.
           ci_state = CASE WHEN excluded.head_sha IS NOT NULL
                            AND excluded.head_sha IS NOT session_pull_requests.head_sha
                           THEN NULL ELSE session_pull_requests.ci_state END,
           ci_head_sha = CASE WHEN excluded.head_sha IS NOT NULL
                               AND excluded.head_sha IS NOT session_pull_requests.head_sha
                              THEN NULL ELSE session_pull_requests.ci_head_sha END,
           ci_suites_json = CASE WHEN excluded.head_sha IS NOT NULL
                                  AND excluded.head_sha IS NOT session_pull_requests.head_sha
                                 THEN NULL ELSE session_pull_requests.ci_suites_json END,
           head_sha = excluded.head_sha,
           provider_created_at = excluded.provider_created_at,
           provider_updated_at = excluded.provider_updated_at,
           merged_at = excluded.merged_at,
           closed_at = excluded.closed_at,
           updated_at = excluded.updated_at
         WHERE excluded.provider_updated_at IS NULL
            OR session_pull_requests.provider_updated_at IS NULL
            OR excluded.provider_updated_at >= session_pull_requests.provider_updated_at`
      )
      .bind(
        record.artifactId,
        record.sessionId,
        record.repositoryExternalId,
        record.repoOwner,
        record.repoName,
        record.prNumber,
        record.url,
        record.lifecycleState,
        record.isDraft ? 1 : 0,
        record.headBranch,
        record.baseBranch,
        record.headSha,
        record.providerCreatedAt,
        record.providerUpdatedAt,
        record.mergedAt,
        record.closedAt,
        record.createdAt,
        record.updatedAt
      )
      .run();

    return { applied: (result.meta.changes ?? 0) > 0 };
  }

  async getByArtifactId(artifactId: string): Promise<SessionPullRequestRecord | null> {
    const row = await this.db
      .prepare("SELECT * FROM session_pull_requests WHERE artifact_id = ?")
      .bind(artifactId)
      .first();

    return row ? decodeSessionPullRequest(row) : null;
  }

  /**
   * The single PR identity boundary. Callers pass everything they know about
   * the PR's identity; the layering lives here, not at call sites:
   *
   * 1. Canonical: stable provider repo id + PR number.
   * 2. Legacy fallback: owner/name + PR number, only against rows that
   *    predate external-id capture (the next upsert upgrades them in place).
   *    Compared case-insensitively — provider repo identifiers are
   *    case-insensitive while our stored casing is display-canonical.
   */
  async getByIdentity(identity: {
    repositoryExternalId?: string | null;
    repoOwner: string;
    repoName: string;
    prNumber: number;
  }): Promise<SessionPullRequestRecord | null> {
    if (identity.repositoryExternalId) {
      const row = await this.db
        .prepare(
          "SELECT * FROM session_pull_requests WHERE repository_external_id = ? AND pr_number = ?"
        )
        .bind(identity.repositoryExternalId, identity.prNumber)
        .first();
      if (row) return decodeSessionPullRequest(row);
    }

    const legacyRow = await this.db
      .prepare(
        `SELECT * FROM session_pull_requests
         WHERE repository_external_id IS NULL
           AND LOWER(repo_owner) = LOWER(?)
           AND LOWER(repo_name) = LOWER(?)
           AND pr_number = ?`
      )
      .bind(identity.repoOwner, identity.repoName, identity.prNumber)
      .first();

    return legacyRow ? decodeSessionPullRequest(legacyRow) : null;
  }

  /**
   * One grouped query producing per-session PR counts by display status for
   * the session list (mirrors the withRepositories join pattern). Sessions
   * without PR records are absent from the map.
   */
  async summariesForSessions(
    sessionIds: readonly string[]
  ): Promise<Map<string, PullRequestSummary>> {
    if (sessionIds.length === 0) return new Map();

    const placeholders = sessionIds.map(() => "?").join(", ");
    const result = await this.db
      .prepare(
        `SELECT session_id,
                COUNT(*) AS total,
                SUM(CASE WHEN lifecycle_state = 'open' AND is_draft = 0 THEN 1 ELSE 0 END) AS open,
                SUM(CASE WHEN lifecycle_state = 'open' AND is_draft = 1 THEN 1 ELSE 0 END) AS draft,
                SUM(CASE WHEN lifecycle_state = 'merged' THEN 1 ELSE 0 END) AS merged,
                SUM(CASE WHEN lifecycle_state = 'closed' THEN 1 ELSE 0 END) AS closed
         FROM session_pull_requests
         WHERE session_id IN (${placeholders})
         GROUP BY session_id`
      )
      .bind(...sessionIds)
      .all<SummaryRow>();

    const summaries = new Map<string, PullRequestSummary>();
    for (const row of result.results || []) {
      summaries.set(row.session_id, {
        total: row.total,
        open: row.open,
        draft: row.draft,
        merged: row.merged,
        closed: row.closed,
      });
    }
    return summaries;
  }

  /**
   * Records a signal applies to: by PR number when GitHub supplied any, else
   * by (repository, head sha). Empty for PRs that do not belong to a session,
   * which is how callers skip all further work.
   */
  async findForSignal(signal: PullRequestSignal): Promise<SessionPullRequestRecord[]> {
    if (signal.prNumbers.length > 0) {
      const records: SessionPullRequestRecord[] = [];
      for (const prNumber of signal.prNumbers) {
        const record = await this.getByIdentity({
          repositoryExternalId: String(signal.repositoryId),
          repoOwner: signal.repoOwner,
          repoName: signal.repoName,
          prNumber,
        });
        if (record) records.push(record);
      }
      return records;
    }

    const result = await this.db
      .prepare(
        `SELECT * FROM session_pull_requests
         WHERE head_sha = ?
           AND (repository_external_id = ?
                OR (repository_external_id IS NULL
                    AND LOWER(repo_owner) = LOWER(?) AND LOWER(repo_name) = LOWER(?)))`
      )
      .bind(signal.headSha, String(signal.repositoryId), signal.repoOwner, signal.repoName)
      .all();
    return (result.results ?? []).map(decodeSessionPullRequest);
  }

  /**
   * Fold one CI or review signal into the PR's stored state. Read-modify-write
   * guarded by the previous JSON values, so two concurrent suite completions
   * cannot overwrite each other; the loser re-reads and retries.
   */
  async applySignal(
    artifactId: string,
    signal: PullRequestSignal
  ): Promise<AppliedPullRequestSignals | null> {
    for (let attempt = 0; attempt < SIGNAL_WRITE_MAX_ATTEMPTS; attempt++) {
      const raw = await this.db
        .prepare(
          `SELECT head_sha, ci_state, ci_head_sha, ci_suites_json, review_state, reviews_json
           FROM session_pull_requests WHERE artifact_id = ?`
        )
        .bind(artifactId)
        .first();
      if (!raw) return null;
      const row = signalRowSchema.parse(raw);

      let ciHeadSha = row.ci_head_sha;
      let ciSuitesJson = row.ci_suites_json;
      let reviewsJson = row.reviews_json;

      if (signal.ci) {
        const { next } = applyCiSignal(
          { headSha: row.ci_head_sha, suites: parseJsonMap<CiSuiteEntry>(row.ci_suites_json) },
          row.head_sha,
          { headSha: signal.headSha, ...signal.ci, eventAtMs: signal.eventAtMs }
        );
        ciHeadSha = next.headSha;
        ciSuitesJson = JSON.stringify(next.suites);
      }
      if (signal.review) {
        reviewsJson = JSON.stringify(
          applyReviewSignal(parseJsonMap(row.reviews_json) as ReviewsByReviewer, {
            ...signal.review,
            eventAtMs: signal.eventAtMs,
          })
        );
      }

      const ciState = ciSuitesJson
        ? aggregateCiState(parseJsonMap<CiSuiteEntry>(ciSuitesJson))
        : null;
      const reviewState = reviewsJson
        ? aggregateReviewState(parseJsonMap(reviewsJson) as ReviewsByReviewer)
        : null;
      const changed = ciState !== row.ci_state || reviewState !== row.review_state;

      if (ciSuitesJson === row.ci_suites_json && reviewsJson === row.reviews_json) {
        return { ciState, reviewState, changed: false };
      }

      const result = await this.db
        .prepare(
          `UPDATE session_pull_requests
           SET ci_state = ?, ci_head_sha = ?, ci_suites_json = ?, review_state = ?, reviews_json = ?
           WHERE artifact_id = ?
             AND ci_suites_json IS ? AND reviews_json IS ? AND ci_head_sha IS ?`
        )
        .bind(
          ciState,
          ciHeadSha,
          ciSuitesJson,
          reviewState,
          reviewsJson,
          artifactId,
          row.ci_suites_json,
          row.reviews_json,
          row.ci_head_sha
        )
        .run();
      if ((result.meta.changes ?? 0) > 0) return { ciState, reviewState, changed };
    }
    throw new Error("session pull request signal write kept conflicting");
  }
}
