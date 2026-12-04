-- 0204: usage_session_daily, the per-session day-grain sums of the ledger (issue 768).
-- Design: docs/design/usage-rollup-lane.md, "usage_session_daily".
--
-- The pages that list or total a person's sessions (the unallocated summary, the
-- untagged list, a session's economics, My project's untagged pressure) read
-- attribution_record raw: one row per token type per request, hundreds of rows
-- for one session-day. This table holds the same rows summed to
-- (person, session, UTC day, tool, project, basis, activity), so those reads
-- aggregate ~40x fewer rows.
--
-- CONTENT CONTRACT: rows are DEFINED as
--   SELECT teammate_id, COALESCE(claude_session_id, instance_id::text),
--          (ts_event AT TIME ZONE 'UTC')::date, tool, project_id,
--          NULLIF(project_basis, ''), NULLIF(activity, ''),
--          SUM(cost_usd), SUM(tokens), COUNT(*), MIN/MAX(ts_event), MAX(instance_id::text)
--     FROM attribution_record GROUP BY the same
-- with no other filter: the readers' own base predicate holds none of status,
-- identity or provenance. It is the ledger summed, not the usage lane (v_resolved_usage):
-- a session has no meaning in the day-grained arms of the lane.
--
-- What is NOT stored, because it changes without a write to these rows and is
-- applied by the reader: the unplaced share (ladder), the frozen remainder,
-- dismissals (session_assignment) and quarantines (session_quarantine), and the
-- project_id / window filters the reader chooses.
--
-- project_basis and activity are NULLIF(.., '') normalised: the unique index below
-- treats NULL and '' as one key (as usage_rollup_daily's does for identity_state),
-- and every reader treats the two alike (basis only ever tests = 'person-none').
--
-- Kept by the usage-rollup worker in the SAME statement as the (day, tool) slice
-- rebuild of usage_rollup_daily, so the usage_rollup_slice stamp proves both
-- tables (server/workers/usage-rollup.ts).
CREATE TABLE usage_session_daily (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id uuid NOT NULL REFERENCES teammate(id),
  session_key text NOT NULL,
  day date NOT NULL,
  tool text NOT NULL,
  project_id uuid REFERENCES project(id),
  project_basis text,
  activity text,
  cost_usd numeric(14, 6) NOT NULL,
  tokens bigint NOT NULL,
  record_count integer NOT NULL,
  first_event timestamptz NOT NULL,
  last_event timestamptz NOT NULL,
  instance_id text NOT NULL
);

-- The upsert arbiter and the delete-by-grain key: COALESCE sentinels, as 0136 / 0201.
CREATE UNIQUE INDEX usage_session_daily_grain_unique ON usage_session_daily (
  teammate_id,
  session_key,
  day,
  tool,
  COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(project_basis, ''),
  COALESCE(activity, '')
);

-- Every reader names one person and a window of days.
CREATE INDEX usage_session_daily_teammate_day_idx ON usage_session_daily (teammate_id, day);

-- The untagged list: one person's rows on no project, newest session first.
CREATE INDEX usage_session_daily_untagged_idx ON usage_session_daily (teammate_id, last_event DESC)
  WHERE project_id IS NULL;

-- Derived data, the same posture as usage_rollup_daily (0136): the admin arm is
-- ('global-finops', 'platform-admin'), never a bare 'admin'. The second arm is the
-- person's own rows, which is what the My usage and My project pages read. Every
-- reader also names the teammate in its SQL (RLS is the floor, not the scope).
ALTER TABLE usage_session_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON usage_session_daily FROM PUBLIC;
CREATE POLICY usage_session_daily_admin_only ON usage_session_daily
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
CREATE POLICY usage_session_daily_own ON usage_session_daily
  FOR SELECT
  USING (teammate_id::text = current_setting('app.user_teammate_id', true));

COMMENT ON TABLE usage_session_daily IS
  'Per-session, per-UTC-day sums of attribution_record (the ledger, not the usage lane), for the reads that list or total one person''s sessions. Written by the usage-rollup worker in the same statement as the (day, tool) slice rebuild of usage_rollup_daily, so usage_rollup_slice proves both. Share, frozen remainder, dismissals and quarantines are applied at read time. Footing against a GROUP BY of attribution_record is test-pinned (tests/integration/workers/usage-session-daily.test.ts). docs/design/usage-rollup-lane.md.';

-- ── Synchronous full-history seed ────────────────────────────────────────
-- As 0136: one aggregate of the ledger at deploy, while the OLD binary still
-- serves, so the readers that arrive with this release find the history in place.
-- A write after this statement's snapshot carries a ts_recorded later than it, and
-- the worker's source-write signal rebuilds that slice (rows and stamp together).
INSERT INTO usage_session_daily
  (teammate_id, session_key, day, tool, project_id, project_basis, activity,
   cost_usd, tokens, record_count, first_event, last_event, instance_id)
SELECT ar.teammate_id,
       COALESCE(ar.claude_session_id, ar.instance_id::text),
       (ar.ts_event AT TIME ZONE 'UTC')::date,
       ar.tool, ar.project_id, NULLIF(ar.project_basis, ''), NULLIF(ar.activity, ''),
       COALESCE(SUM(ar.cost_usd), 0), COALESCE(SUM(ar.tokens), 0)::bigint, COUNT(*)::int,
       MIN(ar.ts_event), MAX(ar.ts_event), MAX(ar.instance_id::text)
  FROM attribution_record ar
 GROUP BY ar.teammate_id, COALESCE(ar.claude_session_id, ar.instance_id::text),
          (ar.ts_event AT TIME ZONE 'UTC')::date, ar.tool, ar.project_id,
          NULLIF(ar.project_basis, ''), NULLIF(ar.activity, '');

ANALYZE usage_session_daily;
