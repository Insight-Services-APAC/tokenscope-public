-- 0264: unpriced records, from the event to the daily rollup.
-- A Codex event that raised credits with no new tokens and no USD price is stored as a row with cost 0, tokens 0 and the
-- reader's no-rate record (metadata cost_availability). 0258's unpriced_tokens is the row's own token count, so it reads 0
-- there, and the rollup sums the row into its grain, where a priced row of the same model and day hides it: the day and the
-- month read as fully priced.
--
-- 1. v_resolved_usage carries unpriced_records: 1 on every share of a source row that had no rate (the same test as
--    unpriced_tokens), whatever its tokens. The view is 0258's definition with the new column appended at the end.
-- 2. usage_rollup_daily.unpriced_records sums it; v_resolved_usage_current and v_usage_rollup_current carry it.
--
-- Rows written before this column read zero, as they did before. The rebuild of Codex's days is queued by the new code's
-- usage-rollup run, not here: this migration runs while the previous revision still serves, and its workers would rebuild
-- without the column (server/usage/unpriced-tokens-handoff.ts). Safe to run again.
ALTER TABLE usage_rollup_daily ADD COLUMN IF NOT EXISTS unpriced_records integer NOT NULL DEFAULT 0;

CREATE OR REPLACE VIEW v_resolved_usage WITH (security_invoker = true) AS
SELECT u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id,
       sh.project_id,
       u.tool, u.ts_event,
       sh.cost_usd,
       sh.tokens,
       u.model, u.token_type, u.identity_state, u.usage_provenance,
       -- An assignment's kind of work fills only rows that carry none (3a rule 4).
       COALESCE(u.activity, sh.activity) AS activity,
       u.model_gap_reason,
       sh.basis,
       sh.assignment_id,
       sh.pct AS share_pct,
       sh.rn::int AS share_rank,
       -- The row's project BEFORE the ladder: what the row itself carries. A
       -- filter on project_id above is on a value worked out per row, which no
       -- index can answer; a read that asks for some projects also filters on
       -- this column and the person (server/usage/ladder.ts, laneOnProjectsSql),
       -- and those two reach the indexes of the tables underneath.
       u.project_id AS own_project_id,
       -- 0202 (#709): Microsoft credits, split like the money.
       sh.credits,
       -- 0241: the work stretch the row fell in (#1109); a share keeps its source row's.
       u.work_item, u.use_case, u.work_source,
       -- 0258: the share's tokens when its source row had no rate; a provider row says so by tokens and no cost.
       (CASE WHEN COALESCE(u.rate_unavailable, u.tool = 'codex' AND u.cost_usd = 0 AND COALESCE(u.tokens, 0) > 0)
             THEN COALESCE(sh.tokens, 0) ELSE 0 END)::bigint AS unpriced_tokens,
       -- 0264: 1 on every share of a source row that had no rate, whatever its tokens: a Codex row that raised
       -- credits with no tokens and no price reads zero unpriced tokens, and this is what still says it is there.
       (CASE WHEN COALESCE(u.rate_unavailable, u.tool = 'codex' AND u.cost_usd = 0 AND COALESCE(u.tokens, 0) > 0)
             THEN 1 ELSE 0 END)::integer AS unpriced_records
  FROM (
    SELECT v.*, (v.ts_event AT TIME ZONE 'UTC')::date AS day
      FROM v_complete_usage v
     WHERE v.identity_state IS DISTINCT FROM 'provisional'
  ) u
  LEFT JOIN LATERAL (
    SELECT ef.shares
      FROM usage_effective ef
     WHERE u.project_id IS NULL
       AND u.project_basis IS DISTINCT FROM 'person-none'
       AND ef.teammate_id = u.teammate_id
       AND ef.tool = CASE WHEN EXISTS (SELECT 1 FROM usage_effective own
                                        WHERE own.teammate_id = u.teammate_id AND own.tool = u.tool)
                          THEN u.tool ELSE '*' END
       AND ef.period @> u.day
     LIMIT 1
  ) e ON true
  CROSS JOIN LATERAL (
    -- Single share: the row itself. No window, no jsonb.
    SELECT u.project_id AS project_id, 100::numeric AS pct,
           (CASE WHEN u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none' THEN 'none'
                 WHEN u.project_id IS NOT NULL AND u.project_basis IS NULL THEN 'before-basis'
                 ELSE 'own-tag' END)::text AS basis,
           NULL::uuid AS assignment_id,
           NULL::text AS activity,
           1::bigint AS rn,
           u.cost_usd::numeric(14, 6) AS cost_usd,
           u.tokens::bigint AS tokens,
           u.credits::numeric(20, 4) AS credits
     WHERE NOT (u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none' AND e.shares IS NOT NULL)
    UNION ALL
    -- Per source row (the window runs inside the lateral, so over this row's
    -- shares only): the largest share takes the row less the others.
    SELECT p.project_id, p.pct, p.basis, p.assignment_id, p.activity, p.rn,
           CASE WHEN p.rn = 1 THEN u.cost_usd - (SUM(p.part_usd) OVER () - p.part_usd)
                ELSE p.part_usd END::numeric(14, 6) AS cost_usd,
           CASE WHEN u.tokens IS NULL THEN NULL
                WHEN p.rn = 1 THEN u.tokens - (SUM(p.part_tokens) OVER () - p.part_tokens)
                ELSE p.part_tokens END::bigint AS tokens,
           CASE WHEN u.credits IS NULL THEN NULL
                WHEN p.rn = 1 THEN u.credits - (SUM(p.part_credits) OVER () - p.part_credits)
                ELSE p.part_credits END::numeric(20, 4) AS credits
      FROM (
        SELECT q.*,
               row_number() OVER (ORDER BY q.pct DESC, q.project_id NULLS LAST, q.basis, q.assignment_id) AS rn,
               -- Cut, never rounded up: three quarter shares of $0.000002
               -- rounded would leave the largest share below zero.
               trunc((u.cost_usd * q.pct / 100)::numeric, 6)::numeric(14, 6) AS part_usd,
               floor(COALESCE(u.tokens, 0) * q.pct / 100)::bigint AS part_tokens,
               trunc((COALESCE(u.credits, 0) * q.pct / 100)::numeric, 4)::numeric(20, 4) AS part_credits
          FROM (
            -- The effective row's shares, each ending with its project.
            SELECT CASE WHEN x.ended THEN NULL ELSE (s->>'p')::uuid END AS project_id,
                   (s->>'pct')::numeric AS pct,
                   CASE WHEN x.ended THEN 'none' ELSE s->>'b' END AS basis,
                   CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN (s->>'src')::uuid END AS assignment_id,
                   CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN s->>'act' END AS activity
              FROM jsonb_array_elements(e.shares) s
              LEFT JOIN project pr ON pr.id = (s->>'p')::uuid
             CROSS JOIN LATERAL (
               SELECT COALESCE(u.day > (pr.end_date AT TIME ZONE 'UTC')::date, false) AS ended
             ) x
            UNION ALL
            -- What the shares leave (a split partly frozen, or a share dropped).
            SELECT NULL::uuid, 100 - t.total, 'none', NULL::uuid, NULL::text
              FROM (SELECT SUM((s->>'pct')::numeric) AS total FROM jsonb_array_elements(e.shares) s) t
             WHERE t.total < 100
          ) q
      ) p
     WHERE u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none' AND e.shares IS NOT NULL
  ) sh;

CREATE OR REPLACE VIEW v_resolved_usage_current WITH (security_invoker = true) AS
SELECT u.teammate_id,
       CASE WHEN t.id IS NULL THEN u.region_id ELSE t.region_id END AS region_id,
       CASE WHEN t.id IS NULL THEN u.org_unit_id ELSE t.org_unit_id END AS org_unit_id,
       CASE WHEN t.id IS NOT NULL AND u.usage_provenance = 'provider-usage'
            THEN c.cost_owning_unit_id ELSE u.cost_owning_unit_id END AS cost_owning_unit_id,
       u.project_id, u.tool, u.ts_event, u.cost_usd, u.tokens, u.model, u.token_type,
       u.identity_state, u.usage_provenance, u.activity, u.model_gap_reason,
       u.basis, u.assignment_id, u.share_pct, u.share_rank, u.own_project_id,
       u.credits, u.work_item, u.use_case, u.work_source, u.unpriced_tokens, u.unpriced_records
  FROM v_resolved_usage u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;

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
       u.credits,
       u.unpriced_tokens,
       u.unpriced_records
  FROM usage_rollup_daily u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
 WHERE u.tool <> 'm365-copilot' OR (SELECT public.m365_usage_visible());
