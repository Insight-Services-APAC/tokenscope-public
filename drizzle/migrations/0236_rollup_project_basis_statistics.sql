-- Joint statistics on the daily rollup's project and basis.
-- A project whose usage an assignment places there reads its month as
-- `project_id = $1 AND basis = 'assigned'`. Postgres multiplies the two
-- conditions' frequencies as if they were unrelated and expects about 1,200 rows
-- where such a project has about 79,000. The project page then sorts those
-- rows several times where it would otherwise hash them. With the pair's
-- statistics the planner sees how often the two go together.
-- Measured in the volume gate: the project page went from 834 ms to 669 ms.
CREATE STATISTICS IF NOT EXISTS usage_rollup_daily_project_basis (mcv, dependencies)
  ON project_id, basis FROM usage_rollup_daily;
ANALYZE usage_rollup_daily;
