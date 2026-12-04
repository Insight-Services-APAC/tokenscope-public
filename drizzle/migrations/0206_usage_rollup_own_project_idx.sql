-- What people put on ONE project themselves (a tag, their own default), over a range of
-- days, from the rollup (issue 768). My project's member gate lists the people the rollup
-- holds such cells for, and the page reads the settled days of those proven current from
-- here instead of the live rows (server/usage/rollup-gate.ts, resolveProjectOwnGate;
-- server/usage/complete-spend.ts, oneProjectRowsSql). The assigned rows have their own
-- partial index (0201); this is its other half.
CREATE INDEX usage_rollup_daily_own_project_day_idx ON usage_rollup_daily (project_id, day, teammate_id)
  WHERE basis <> 'assigned';
