-- 0188 — v_provider_usage_fact_current also carries the row's STAMPED Business
-- Unit, the rows with no person get an index by unit and day, and the lane
-- gets indexes by provider and day and by source and write time.
--
-- Issue 671 (performance.md P8, P11), the provider lane's twin of 0187. The
-- Business Unit drill's tier-exposure card filtered this view on
-- cost_owning_unit_id, a CASE over a teammate join that no index can serve, so
-- it read the provider lane's window for everyone (a sequential scan of
-- provider_usage_fact at 14,000 people in the volume gate). The view's lens
-- (mig 0162) is two cases:
--   - a row with a person belongs to that person's unit NOW (teammate_id is a
--     foreign key, so a row with a person always finds them);
--   - a row with no person (an unresolved actor) keeps the unit stamped on it.
-- With the stamped column exposed, a Business Unit clamp says exactly that as two
-- arms on base-table columns: teammate_id = ANY(the unit's members now), served
-- by provider_usage_fact_teammate_date_tool_idx (0121), and the no-person arm,
-- served by the partial index below. See fetchCostCentreTierExposure in
-- server/reporting/cost-centres.ts; the volume gate checks the plan.
--
-- Appended as the LAST column, which CREATE OR REPLACE VIEW permits; every
-- existing column keeps its name, type and position. security_invoker as before.

CREATE OR REPLACE VIEW v_provider_usage_fact_current WITH (security_invoker = true) AS
SELECT f.id,
       f.raw_batch_id,
       f.source,
       f.provider,
       f.provider_org_id,
       f.provider_enterprise_id,
       f.teammate_id,
       f.actor_ref,
       f.date,
       f.tool,
       f.model,
       f.cost_type,
       CASE WHEN t.id IS NULL THEN f.region_id ELSE t.region_id END AS region_id,
       CASE WHEN t.id IS NULL THEN f.org_unit_id ELSE t.org_unit_id END AS org_unit_id,
       CASE WHEN t.id IS NULL THEN f.cost_owning_unit_id ELSE c.cost_owning_unit_id END AS cost_owning_unit_id,
       f.dimension_source,
       f.cost_usd,
       f.currency,
       f.input_tokens,
       f.output_tokens,
       f.cache_read_tokens,
       f.cache_creation_tokens,
       f.requests,
       f.pulled_at,
       f.data_refreshed_at,
       f.web_search_requests,
       f.context_window,
       f.cost_owning_unit_id AS stamped_cost_owning_unit_id
  FROM provider_usage_fact f
  LEFT JOIN teammate t ON t.id = f.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;

COMMENT ON VIEW v_provider_usage_fact_current IS
  'provider_usage_fact with region_id / org_unit_id / cost_owning_unit_id from the teammate''s CURRENT placement. A row with no teammate (an unresolved actor) keeps its stamped, NULL, homing. stamped_cost_owning_unit_id is the unit stamped on the row, so a Business Unit clamp can be written on base-table columns (mig 0188). The billed drivers axis and the tier-exposure card read this.';

-- Rows with no person are the unresolved actors: few, but a Business Unit clamp
-- must find them without reading the window for everyone.
CREATE INDEX IF NOT EXISTS provider_usage_fact_unpersoned_unit_date_idx
  ON provider_usage_fact (cost_owning_unit_id, date)
  WHERE teammate_id IS NULL;

-- "Has this provider's adapter ever written?" (fetchTierExposure's presence
-- probe, server/reporting/engine/tier-exposure.ts) is unwindowed. Asked as
-- MIN(date) WHERE provider = $p, this index answers it in one lookup per
-- provider; with no index on provider it read the lane sequentially (the volume
-- gate's Business Unit drill, issue 671). Part 675 (monthly partitions) must
-- carry this index onto the partitioned table.
CREATE INDEX IF NOT EXISTS provider_usage_fact_provider_date_idx
  ON provider_usage_fact (provider, date);

-- "When did this source last write?" (the teammate report's freshness clock,
-- server/reporting/teammate-freshness.ts) is MAX(pulled_at) per source,
-- unwindowed. This index answers it in one lookup per source; the clock had
-- joined every row of the source (a sequential scan of the lane on the volume
-- gate's teammate report, issue 671). Part 675 carries it too.
CREATE INDEX IF NOT EXISTS provider_usage_fact_source_pulled_at_idx
  ON provider_usage_fact (source, pulled_at);
