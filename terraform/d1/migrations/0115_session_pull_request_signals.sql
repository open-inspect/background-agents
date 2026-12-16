-- CI and review signals for session pull requests. Nullable, no backfill: the
-- first check_suite / workflow_run / pull_request_review webhook for a PR that
-- belongs to a session fills them in.
--
-- ci_suites_json:  {suiteKey: {state, at}} for ci_head_sha, so one passing suite
--                  cannot mask a running one. ci_state is the aggregate.
-- reviews_json:    {reviewer: {id, state, at}}, latest approval or change request
--                  per reviewer. review_state is the aggregate.
-- A new head sha clears the ci_* columns (see the session_pull_requests upsert).

ALTER TABLE session_pull_requests ADD COLUMN ci_state TEXT
  CHECK (ci_state IN ('running', 'passed', 'failed'));
ALTER TABLE session_pull_requests ADD COLUMN ci_head_sha TEXT;
ALTER TABLE session_pull_requests ADD COLUMN ci_suites_json TEXT;
ALTER TABLE session_pull_requests ADD COLUMN review_state TEXT
  CHECK (review_state IN ('approved', 'changes_requested'));
ALTER TABLE session_pull_requests ADD COLUMN reviews_json TEXT;

-- Fallback lookup when a CI event carries no pull_requests[] (head sha match).
CREATE INDEX IF NOT EXISTS idx_spr_head_sha
  ON session_pull_requests (head_sha)
  WHERE head_sha IS NOT NULL;
