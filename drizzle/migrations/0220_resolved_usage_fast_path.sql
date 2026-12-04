-- 0220: v_resolved_usage spends window arithmetic only on rows that are split (issue 814).
--
-- why(814): Home and My usage slow down as the UTC day fills. The volume gate seeds one
-- person with 70,000 rows today and the plans show every slow read spending its time in the
-- per-row nodes of 0202's share lateral (WindowAgg, Sort, Limit, Subquery Scan, loops=70000):
-- the share set was built, ranked and split with window functions for EVERY row, though
-- almost every row ends as ONE share at 100%, where the split is the identity.
--
-- Now the lateral holds two arms with mutually exclusive predicates, written only on outer
-- columns (project_id, project_basis, the looked-up shares), so the planner gates each arm
-- with a one-time filter and the window arm is skipped for the rows that do not need it:
--   single share  a row with its own project, marked "not on a project" (person-none), or
--                 with no effective row (nothing applies, "not broken down yet"): the share
--                 is the row itself (pct 100, rank 1; money, tokens and credits unchanged).
--   split         a row with an effective row: its shares and what they leave, split exactly
--                 as in 0202 (window arithmetic, ended projects, the largest share takes
--                 the remainder, credits).
-- The two predicates are exact complements and never NULL, so every row takes one arm. An
-- effective row with an empty share list takes the split arm and yields no row, as in 0202.
--
-- Why one scan: a first version used a UNION ALL of two whole branches, which put
-- v_complete_usage (a large view tree) into the plan twice. The planner did that work twice
-- in every read (55 to 173 ms of planning each) and every ordinary person got slower on the
-- volume gate. The view is scanned once here, as in 0202.
--
-- Same columns, names, types and order as 0202, so v_resolved_usage_current and everything
-- built on the view keep working. No figure moves: the integration test compares this
-- definition with 0202's, row for row (tests/integration/usage/resolved-usage-fast-path.test.ts).
-- For a single share at 100%: part = trunc(x * 100 / 100), and the largest share takes
-- x - (SUM(part) - part) = x, cast to the same column type as before. NULL stays NULL.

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
       sh.credits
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
