-- 0273: the figures behind FinOps, Practice (docs/design/ideas/finops-advisory/SPEC.md F3).
--
-- One row per settled UTC day the page needs: the last settled day and the thirteen Sundays before
-- it. Each row holds counts for the 28 days ending on its day, per region and tool, worked out from
-- attribution_aggregate and usage_signal_record by the finops-levers worker
-- (server/finops/practice-store.ts), which also deletes the days the page no longer needs. The body
-- names nobody: it holds counts, sums and region ids only. It is read through one contract
-- (server/finops/practice-measures.ts), and a body that does not match it is worked out again.
--
-- ROLLBACK. House convention: no down-migration. An older image never reads this table.
CREATE TABLE finops_practice_day (
  day date PRIMARY KEY,
  computed_at timestamptz NOT NULL DEFAULT now(),
  body jsonb NOT NULL
);

REVOKE ALL ON finops_practice_day FROM PUBLIC;
CREATE POLICY finops_practice_day_admin ON finops_practice_day FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');
