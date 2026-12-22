-- 0265: a project's last day is the day before its exclusive end (issue 1216).
--
-- A project's end_date is exclusive: the app writes the chosen day at 00:00 UTC and the project has ended from
-- that instant (end_date <= now). Its last day is therefore the UTC day of end_date - 1 microsecond, as the
-- outlook and the budget-ending rule already read it. The resolver read the UTC day OF end_date as the last
-- day, so a project ending 1 Mar 00:00 kept its default and assigned shares on 1 Mar, one day too many.
--
-- 1. project_last_day(end_at): the one definition, used here and by the app's SQL (server/projects/end-date.ts).
--    NULL for an open end. The same day as before for an end that is not exactly 00:00 UTC.
-- 2. project_ended_day (0199), the freeze's bound and the "frozen" label: the project's last day.
-- 3. v_resolved_usage: a share's project has ended on a day after its last day. 0264's definition with that
--    one predicate changed.
-- 4. People whose stored shares name such a project are resolved again: a frozen share stops a day earlier, and
--    whatever comes next for that person takes the day.
-- 5. The rollup rebuilds the one day that moves, for each project whose end is exactly 00:00 UTC on a day the
--    rollup still holds and may change, for everyone whose effective rows name it (as usage_project_end_moved, 0199).
--
-- The trigger usage_project_end_moved (0199) needs nothing: it rebuilds from the earlier end's own day, which
-- covers the first day that moves under either reading. Safe to run again.

CREATE OR REPLACE FUNCTION project_last_day(end_at timestamptz) RETURNS date
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT ((end_at AT TIME ZONE 'UTC') - interval '1 microsecond')::date
$$;

CREATE OR REPLACE FUNCTION project_ended_day(p uuid) RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT project_last_day(pr.end_date)
    FROM project pr
   WHERE pr.id = p AND pr.end_date IS NOT NULL AND pr.end_date < now()
$$;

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
               SELECT COALESCE(u.day > project_last_day(pr.end_date), false) AS ended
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


SELECT usage_resolve_people(array_agg(DISTINCT e.teammate_id), 'project-last-day-people',
                            '0265: a project''s end day is after its last day')
  FROM project pr
  JOIN usage_effective e ON e.shares @> jsonb_build_array(jsonb_build_object('p', pr.id))
 WHERE pr.end_date IS NOT NULL
   AND project_last_day(pr.end_date) < (pr.end_date AT TIME ZONE 'UTC')::date
   AND (pr.end_date AT TIME ZONE 'UTC')::date BETWEEN usage_edit_floor() AND usage_today();

SELECT request_rollup_rebuild('project-last-day:' || x.id, x.people, x.day, x.day, NULL,
                              '0265: a project''s end day is after its last day')
  FROM (
    SELECT pr.id, (pr.end_date AT TIME ZONE 'UTC')::date AS day,
           (SELECT array_agg(DISTINCT e.teammate_id) FROM usage_effective e
             WHERE e.shares @> jsonb_build_array(jsonb_build_object('p', pr.id))) AS people
      FROM project pr
     WHERE pr.end_date IS NOT NULL
       AND project_last_day(pr.end_date) < (pr.end_date AT TIME ZONE 'UTC')::date
  ) x
 WHERE x.people IS NOT NULL
   AND x.day BETWEEN usage_edit_floor() AND usage_today();
