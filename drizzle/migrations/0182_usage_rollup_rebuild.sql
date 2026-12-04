-- 0182 — rebuild the usage rollup from the view 0181 changed.
--
-- usage_rollup_daily is derived from v_complete_usage (mig 0136), and 0181
-- changed what the view returns for all history: the days of people who have
-- never signed in moved from rest-of-day rows to provider usage. The rollup is
-- rebuilt from the view, the 0136/0138 shape.
--
-- LOCKS AND TIME, stated plainly. TRUNCATE takes an ACCESS EXCLUSIVE lock on
-- usage_rollup_daily for this transaction, so report reads of the rollup WAIT
-- until the rebuild commits; nothing else is locked (it is its own file for that
-- reason: 0180 and 0181 do not hold their locks through it). The rebuild reads
-- the whole history through the view. On an estate of hundreds of people that
-- is of the order of a minute; it grows with people times days.

-- ── The rollup, rebuilt from the view (the 0138 shape) ───────────────────────
TRUNCATE usage_rollup_daily;
INSERT INTO usage_rollup_daily
  (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
   tool, model, usage_provenance, model_gap_reason, activity, identity_state,
   cost_usd, tokens, record_count)
SELECT (u.ts_event AT TIME ZONE 'UTC')::date AS day,
       u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id, u.project_id,
       u.tool, u.model, u.usage_provenance, u.model_gap_reason, u.activity,
       NULLIF(u.identity_state, ''),
       COALESCE(SUM(u.cost_usd), 0), COALESCE(SUM(u.tokens), 0), COUNT(*)
FROM v_complete_usage u
GROUP BY (u.ts_event AT TIME ZONE 'UTC')::date,
         u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id, u.project_id,
         u.tool, u.model, u.usage_provenance, u.model_gap_reason, u.activity,
         NULLIF(u.identity_state, '');
ANALYZE usage_rollup_daily;
