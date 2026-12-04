-- 0187 — v_usage_rollup_current also carries the row's STAMPED Business Unit.
--
-- Issue 671 (performance.md P8). A Business Unit filter on the view's
-- cost_owning_unit_id is a filter on a CASE over a teammate join, which no index
-- can serve, so every BU-clamped engine read (the drill's KPIs, per-person
-- cohort, daily metrics, budget coverage, trends) read the whole window for
-- everyone. The lens is two cases (mig 0162):
--   - a provider-usage row with a person belongs to that person's unit NOW;
--   - every other row keeps the unit stamped on it.
-- With the stamped column exposed, a BU clamp can say exactly that as two arms
-- on base-table columns, which the planner can push into usage_rollup_daily and
-- answer from its indexes (cost_owning_unit_id, day) and (teammate_id, day)
-- instead of reading the window for everyone: see ccLensClamp in
-- server/reporting/cost-centres.ts. The volume gate (tests/volume/routes.ts)
-- checks the plans it actually gets at 14,000 people.
--
-- Appended as the LAST column, which CREATE OR REPLACE VIEW permits; every
-- existing column keeps its name, type and position. security_invoker as before.

CREATE OR REPLACE VIEW v_usage_rollup_current WITH (security_invoker = true) AS
SELECT u.id,
       u.day,
       u.teammate_id,
       CASE WHEN t.id IS NULL THEN u.region_id ELSE t.region_id END AS region_id,
       CASE WHEN t.id IS NULL THEN u.org_unit_id ELSE t.org_unit_id END AS org_unit_id,
       CASE WHEN t.id IS NOT NULL AND u.usage_provenance = 'provider-usage'
            THEN c.cost_owning_unit_id
            ELSE u.cost_owning_unit_id
       END AS cost_owning_unit_id,
       u.project_id,
       u.tool,
       u.model,
       u.usage_provenance,
       u.model_gap_reason,
       u.activity,
       u.cost_usd,
       u.tokens,
       u.record_count,
       u.refresh_at,
       u.identity_state,
       u.cost_owning_unit_id AS stamped_cost_owning_unit_id
  FROM usage_rollup_daily u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;

COMMENT ON VIEW v_usage_rollup_current IS
  'usage_rollup_daily with region_id / org_unit_id from the teammate''s CURRENT placement and, on provider-usage rows only, the person''s current Business Unit (v_org_unit_cost_owner); otel-emitted rows keep the project''s Business Unit, api-reconciled rows keep NULL. stamped_cost_owning_unit_id is the unit stamped on the row, so a Business Unit clamp can be written on base-table columns (mig 0187). Every report that groups or scopes by placement reads this (docs/design/current-org-lens/00-design.md).';
