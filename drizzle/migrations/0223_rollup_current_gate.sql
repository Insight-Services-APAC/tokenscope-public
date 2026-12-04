-- why(invariant): the current-placement rollup view hides Microsoft rows while Microsoft usage is off or no tenant is connected; the rows stay stored, so a switch back on or a reconnect shows them at once.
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
       u.cost_owning_unit_id AS stamped_cost_owning_unit_id,
       u.basis,
       u.assignment_id,
       u.credits
  FROM usage_rollup_daily u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
 WHERE u.tool <> 'm365-copilot' OR (SELECT public.m365_usage_visible());
