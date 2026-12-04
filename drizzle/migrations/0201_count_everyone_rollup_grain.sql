-- 0201: Count everyone, the rollup's grain (issue 676).
--
-- usage_rollup_daily gained basis and assignment_id in 0200. Here they join
-- its grain (the unique index the usage-rollup worker's upsert arbitrates on:
-- server/workers/usage-rollup.ts GRAIN_ARBITER), and the rollup is asked to
-- rebuild itself once from v_resolved_usage.
--
-- Its own file, and so its own transaction, on purpose. The ALTER TABLE in
-- 0200 holds ACCESS EXCLUSIVE until it commits; building a 14-expression
-- unique index over a large rollup (10 to 15 million rows at the sizes in the
-- spec, section 7) inside that transaction would stop every report for the
-- whole build. Here the build takes only a SHARE lock: reports keep reading,
-- and only the worker's writes wait. The old index is dropped once the new one
-- exists, which needs ACCESS EXCLUSIVE for an instant.
--
-- DEPLOY WINDOW (as 0138): after this commits, the OLD revision's worker still
-- upserts on the 12-expression arbiter, finds no matching index and fails its
-- tick (its transaction rolls back; nothing is half-written) until traffic
-- moves to the new revision. The new revision serves the rebuild asked for
-- below.
-- 0200 added the basis check NOT VALID; the scan happens here, where it blocks
-- neither readers nor writers.
ALTER TABLE usage_rollup_daily VALIDATE CONSTRAINT usage_rollup_daily_basis_chk;

CREATE UNIQUE INDEX usage_rollup_daily_grain_unique_0201 ON usage_rollup_daily (
  day,
  teammate_id,
  COALESCE(region_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(org_unit_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(cost_owning_unit_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
  tool,
  COALESCE(model, ''),
  usage_provenance,
  COALESCE(model_gap_reason, ''),
  COALESCE(activity, ''),
  COALESCE(identity_state, ''),
  basis,
  COALESCE(assignment_id, '00000000-0000-0000-0000-000000000000'::uuid)
);
DROP INDEX usage_rollup_daily_grain_unique;
ALTER INDEX usage_rollup_daily_grain_unique_0201 RENAME TO usage_rollup_daily_grain_unique;

CREATE INDEX usage_rollup_daily_assignment_idx ON usage_rollup_daily (assignment_id)
  WHERE assignment_id IS NOT NULL;

-- What assignments placed on ONE project over a range of days: the read of the
-- two project pages and the team export (server/usage/complete-spend.ts,
-- oneProjectRowsSql), which take that part of a project figure from here and
-- not from the live rows. Assigned rows only: a project's tagged usage is read
-- live there, and the rest of the rollup is read by person or by unit.
CREATE INDEX usage_rollup_daily_assigned_project_day_idx ON usage_rollup_daily (project_id, day)
  WHERE basis = 'assigned';

-- One full rebuild from v_resolved_usage over every day the rollup keeps (the
-- worker serves it in day chunks): provisional rows drop out of the rollup,
-- and every row gets its basis. Only where the rollup holds rows: a new
-- install has none, its first build already reads the resolved view, and a
-- request with nothing to rebuild would keep every reader on the live view
-- (server/usage/rollup-gate.ts) until a worker run cleared it.
SELECT request_rollup_rebuild(
  'count-everyone-0201', NULL,
  (SELECT MIN(day) FROM usage_rollup_daily), usage_today(), NULL,
  '0201: basis in the grain, built from the resolved view')
 WHERE EXISTS (SELECT 1 FROM usage_rollup_daily);
