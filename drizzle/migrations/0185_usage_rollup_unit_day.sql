-- 0185 — an index on usage_rollup_daily (cost_owning_unit_id, day) (issue 671,
-- rule P10 of docs/design/ideas/m365-copilot-credits/performance.md).
--
-- A Business Unit's people list reads the rollup under the current lens
-- (server/reporting/cost-centres.ts ccRollupClamp): rows not from the provider,
-- and provider rows with no person, belong to the unit STAMPED on them. That
-- arm filters on (cost_owning_unit_id, day); the table had indexes on region,
-- org unit, person and day, but not this one, so the arm read every row of the
-- window. The other arm (provider rows of the unit's people) uses the existing
-- (teammate_id, day) index.

CREATE INDEX usage_rollup_daily_cou_day_idx ON usage_rollup_daily (cost_owning_unit_id, day);
