-- 0200: Count everyone, reading it (issue 676).
--
-- docs/design/ideas/count-everyone/spec.md sections 3, 6 and 7.
--
-- 1. v_complete_usage gains project_basis (how a row got its project, 0198),
--    appended as its last column. The definition is 0181's, copied from that
--    file with only the five project_basis lines added (0189 recreated it
--    unchanged from the database's own text). The base view stays UNRESOLVED:
--    Finance's project overlay and every §B reader keep seeing own tags only.
-- 2. v_resolved_usage: the ONE resolution of the ladder (own choice, own
--    default, assignment, none), with the provisional exclusion and split
--    shares. Every project figure and every basis reads it or the rollup
--    built from it (spec section 6, "One answer everywhere").
-- 3. usage_rollup_daily gains basis and assignment_id. They join its grain,
--    and the rollup is rebuilt once from v_resolved_usage, in 0201: the index
--    build must not share a transaction with the ALTER TABLE here.

-- ── 1. The base view, with the row basis ──────────────────────────────────
CREATE OR REPLACE VIEW v_complete_usage
WITH (security_invoker = true) AS
  WITH
  -- Σ of the write-time children per parent (0123). The writer guarantees
  -- Σ children ≤ parent for cost AND tokens (the descending cap), so the
  -- remainders below are never negative — the GREATEST(0, …) caps are belt
  -- and braces per measure, not load-bearing arithmetic.
  uu_children AS (
    SELECT
      m.unaccounted_usage_id,
      SUM(m.cost_usd)::numeric(14, 6) AS child_usd,
      SUM(m.tokens)::bigint AS child_tokens
    FROM unaccounted_usage_model m
    GROUP BY m.unaccounted_usage_id
  ),
  -- The provider's days that the provider arm carries (0180):
  --   a tool that can never be tagged (as before), or
  --   any tool, for a person who does not break their usage down and has no
  --   rest-of-day row for the key.
  -- NOT MATERIALIZED: both arm-3 branches read it, and a window or person
  -- predicate on the view must reach v_teammate_usage_daily through it.
  provider_days AS NOT MATERIALIZED (
    SELECT vtd.teammate_id, vtd.day, vtd.tool, vtd.usage_usd, vtd.tokens,
           vtd.region_id, vtd.org_unit_id, vtd.cost_owning_unit_id
      FROM v_teammate_usage_daily vtd
     WHERE vtd.usage_usd > 0
       AND (
         vtd.tool IN (
          'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
          'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
         )
         OR (
           EXISTS (
             SELECT 1 FROM teammate t
              WHERE t.id = vtd.teammate_id
                AND t.signed_in_at IS NULL
                AND t.device_confirmed_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM unaccounted_usage uu
              WHERE uu.teammate_id = vtd.teammate_id
                AND uu.day = vtd.day
                AND uu.tool = vtd.tool
           )
         )
       )
  )
  -- ── Arm 1 (otel-emitted) — 0113's definition verbatim + the new column ─────
  SELECT
    ar.teammate_id, ar.region_id, ar.org_unit_id, ar.cost_owning_unit_id, ar.project_id, ar.tool,
    ar.ts_event, ar.cost_usd, ar.tokens,
    ar.model,
    ar.token_type,
    ar.identity_state,
    'otel-emitted'::text AS usage_provenance,     -- 0101: see shared/usage/provenance.ts
    ar.activity,                                   -- 0113
    NULL::text AS model_gap_reason,                -- 0124: a named model has no gap
    ar.project_basis                               -- 0200: how the row got its project
  FROM attribution_record ar
  WHERE NOT EXISTS (
    SELECT 1 FROM session_quarantine sq
     WHERE sq.teammate_id = ar.teammate_id
       AND sq.conversation_id = COALESCE(ar.claude_session_id, ar.instance_id::text)
       AND sq.resolved_at IS NULL
       AND sq.reason = 'api-uncorroborated'
  )
  AND ar.tool NOT IN (
    'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
    'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
  )
  AND NOT (
    ar.identity_state IS NOT DISTINCT FROM 'provisional'
    AND ar.billing_lane IS DISTINCT FROM 'self-billed'
    AND EXISTS (
      SELECT 1
        FROM teammate st
        JOIN teammate rt
          ON lower(rt.email) = lower(st.email)
         AND NOT rt.provisional
       WHERE st.id = ar.teammate_id
         AND st.provisional
         -- 0180: the provider's day for the real person is in the lane either as
         -- their rest-of-day row (arm 2) or, when they do not break their usage
         -- down, as the provider's day itself (arm 3).
         AND (
           EXISTS (
             SELECT 1 FROM unaccounted_usage rest
              WHERE rest.teammate_id = rt.id
                AND rest.day = (ar.ts_event AT TIME ZONE 'UTC')::date
                AND rest.tool = ar.tool
           )
           OR (rt.signed_in_at IS NULL AND rt.device_confirmed_at IS NULL)
         )
         -- And the provider's day must still be there, by dollars or tokens: a
         -- rest-of-day row kept after its provider day disappeared (a tagged or
         -- dismissed row) stands for nothing, and the sessions are then the only
         -- evidence again. A scalar subquery, asked by key (0179).
         AND (
           SELECT COALESCE(bool_or(vtd.usage_usd > 0 OR COALESCE(vtd.tokens, 0) > 0), false)
             FROM v_teammate_usage_daily vtd
            WHERE vtd.teammate_id = rt.id
              AND vtd.day = (ar.ts_event AT TIME ZONE 'UTC')::date
              AND vtd.tool = ar.tool
         )
    )
  )
  UNION ALL
  -- ── Arm 2a (api-reconciled) — the write-time children (D4) ─────────────────
  -- Children inherit the parent's project_id, so a TAGGED fill day's models
  -- flow to its project. They carry the parent's day/activity/identity; only
  -- model, cost and tokens are their own.
  SELECT
    uu.teammate_id, uu.region_id, uu.org_unit_id, NULL::uuid AS cost_owning_unit_id, uu.project_id, uu.tool,
    (uu.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    m.cost_usd, m.tokens,
    m.model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'api-reconciled'::text AS usage_provenance,
    uu.activity,
    NULL::text AS model_gap_reason,
    uu.project_basis
  FROM unaccounted_usage uu
  JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = uu.id
  WHERE uu.cost_usd > 0
    AND uu.tool NOT IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
  UNION ALL
  -- ── Arm 2b (api-reconciled) — the reason-typed remainder (D3 step 4) ───────
  -- ONE rule for the with-children shortfall, the no-children case (Σ = 0) and
  -- everything between: emit the remainder row when the COST remainder OR the
  -- TOKEN remainder is positive (0125), each measure GREATEST(0, …)-capped
  -- independently, typed by the parent's stamped reason, else
  -- 'unmodelled-provider-cost'. A cost-exact/token-short parent surfaces as a
  -- $0 row carrying the missing tokens — token conservation does not depend on
  -- the money also falling short.
  SELECT
    uu.teammate_id, uu.region_id, uu.org_unit_id, NULL::uuid AS cost_owning_unit_id, uu.project_id, uu.tool,
    (uu.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    GREATEST(0, uu.cost_usd - COALESCE(c.child_usd, 0))::numeric(14, 6) AS cost_usd,
    GREATEST(0, COALESCE(uu.tokens, 0) - COALESCE(c.child_tokens, 0))::bigint AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'api-reconciled'::text AS usage_provenance,
    uu.activity,
    COALESCE(uu.model_gap_reason, 'unmodelled-provider-cost') AS model_gap_reason,
    uu.project_basis
  FROM unaccounted_usage uu
  LEFT JOIN uu_children c ON c.unaccounted_usage_id = uu.id
  WHERE uu.cost_usd > 0
    AND uu.tool NOT IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
    AND (uu.cost_usd - COALESCE(c.child_usd, 0) > 0
         OR COALESCE(uu.tokens, 0) - COALESCE(c.child_tokens, 0) > 0)
  UNION ALL
  -- ── Arm 3a (provider-usage) — the observed per-model fan-out (D5) ──────────
  -- The provider's cost rows for the key, by model (provider_usage_fact; model
  -- NOT NULL; across sources). Measure exclusivity (0118 measure_chk) makes the
  -- plain SUMs safe: SUM(cost_usd) sees only cost rows, the FILTERed token sum
  -- only token rows; a github MODEL row (requests only) contributes neither and
  -- is dropped by the usd/tokens gate; github money (model NULL, 0120) never
  -- enters. btrim mirrors the writer (D9).
  -- Guarded: a key whose facts overrun its authoritative total emits NO fan-out
  -- (see arm 3b). Equality is not an overrun: a fully modelled day fans out
  -- completely and emits no NULL-model row.
  -- 0180: read by key through LATERAL (was a pre-aggregation of every fact row).
  SELECT
    pd.teammate_id, pd.region_id, pd.org_unit_id, pd.cost_owning_unit_id, NULL::uuid AS project_id, pd.tool,
    (pd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    fm.usd AS cost_usd, fm.tokens,
    fm.model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,                        -- 0113: untaggable, so no activity axis
    NULL::text AS model_gap_reason,
    NULL::text AS project_basis
  FROM provider_days pd
  CROSS JOIN LATERAL (
    SELECT fmi.model, fmi.usd, fmi.tokens,
           (SUM(fmi.usd) OVER ())::numeric(14, 6) AS key_usd
      FROM (
        SELECT
          btrim(f.model) AS model,
          COALESCE(SUM(f.cost_usd), 0)::numeric(14, 6) AS usd,
          COALESCE(
            SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
              FILTER (WHERE f.cost_type IS NULL),
            0
          )::bigint AS tokens
        FROM provider_usage_fact f
        WHERE f.teammate_id = pd.teammate_id
          AND f.date = pd.day
          AND f.tool = pd.tool
          AND f.model IS NOT NULL
        GROUP BY btrim(f.model)
      ) fmi
  ) fm
  WHERE fm.key_usd <= pd.usage_usd
    AND (fm.usd > 0 OR fm.tokens > 0)
  UNION ALL
  -- ── Arm 3b (provider-usage) — the remainder / overrun row (D5, r1-H3) ──────
  -- Normal: emitted when the cost remainder OR the token remainder is positive
  -- (0125). Money the provider reports with no model lands here whole (GitHub
  -- sends none by model, so its fan-out is empty).
  -- Overrun: decided on COST alone: the WHOLE day, unfanned,
  -- 'provider-revision-drift'.
  -- Per key, cost adds up to the provider's day and tokens to its tokens, in
  -- every case.
  -- The reason names why there is no model: the day's grain for GitHub's tools,
  -- 'surface-remainder' for the Claude surfaces, and for a taggable tool the
  -- reason the rest-of-day rows use ('unmodelled-provider-cost').
  SELECT
    pd.teammate_id, pd.region_id, pd.org_unit_id, pd.cost_owning_unit_id, NULL::uuid AS project_id, pd.tool,
    (pd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    CASE WHEN fk.fact_usd > pd.usage_usd
         THEN pd.usage_usd
         ELSE GREATEST(0, pd.usage_usd - fk.fact_usd)::numeric(14, 6)
    END AS cost_usd,
    CASE WHEN fk.fact_usd > pd.usage_usd
         THEN COALESCE(pd.tokens, 0)::bigint
         ELSE GREATEST(0, COALESCE(pd.tokens, 0) - fk.fact_tokens)::bigint
    END AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,                        -- 0113: untaggable, so no activity axis
    CASE WHEN fk.fact_usd > pd.usage_usd THEN 'provider-revision-drift'
         WHEN pd.tool IN ('copilot-agent', 'copilot-cli') THEN 'provider-day-grain'
         WHEN pd.tool IN (
           'claude-ai', 'claude-cowork', 'claude-office',
           'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
         ) THEN 'surface-remainder'
         ELSE 'unmodelled-provider-cost'
    END AS model_gap_reason,
    NULL::text AS project_basis
  FROM provider_days pd
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(SUM(f.cost_usd), 0)::numeric(14, 6) AS fact_usd,
      COALESCE(
        SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
          FILTER (WHERE f.cost_type IS NULL),
        0
      )::bigint AS fact_tokens
    FROM provider_usage_fact f
    WHERE f.teammate_id = pd.teammate_id
      AND f.date = pd.day
      AND f.tool = pd.tool
      AND f.model IS NOT NULL
  ) fk
  WHERE fk.fact_usd > pd.usage_usd
     OR pd.usage_usd - fk.fact_usd > 0
     OR COALESCE(pd.tokens, 0) - fk.fact_tokens > 0;
-- ── 2. The resolved view ────────────────────────────────────────────────────
-- One row of v_complete_usage becomes one or more rows here:
--   own choice  a row with a project keeps it (basis own-tag; before-basis if
--               written before this release, nothing guessed); a row marked
--               "not on a project" stays without one (own-tag: the person
--               broke it down);
--   otherwise   the person's effective row for that day and tool
--               (usage_effective: own default, then assignment) gives the
--               project(s), each share ending on its project's CURRENT end
--               day (that day included); the rest is "not broken down yet".
-- A tool the person has effective rows for reads only those; any other tool
-- reads the all-tools ('*') rows. The resolver (0199) keeps a tool's own rows
-- complete, so the two never have to be combined, day by day or share by share.
-- Shares are exact: every share but the largest is its percent of the row
-- (money rounded to a millionth of a dollar, tokens rounded down to a whole
-- one), and the largest takes what is left, so the shares of a row add back to
-- the row. share_rank 1 marks that largest share: counting rows where it is 1
-- counts each source row once, however it was split.
-- Provisional sessions never add to a total (spec 3a rule 2): they are left
-- out here, once, instead of at each reader.
CREATE VIEW v_resolved_usage WITH (security_invoker = true) AS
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
       u.project_id AS own_project_id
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
    -- Per source row (the window runs inside the lateral, so over this row's
    -- shares only): the largest share takes the row less the others.
    SELECT p.project_id, p.pct, p.basis, p.assignment_id, p.activity, p.rn,
           CASE WHEN p.rn = 1 THEN u.cost_usd - (SUM(p.part_usd) OVER () - p.part_usd)
                ELSE p.part_usd END::numeric(14, 6) AS cost_usd,
           CASE WHEN u.tokens IS NULL THEN NULL
                WHEN p.rn = 1 THEN u.tokens - (SUM(p.part_tokens) OVER () - p.part_tokens)
                ELSE p.part_tokens END::bigint AS tokens
      FROM (
        SELECT q.*,
               row_number() OVER (ORDER BY q.pct DESC, q.project_id NULLS LAST, q.basis, q.assignment_id) AS rn,
               -- Cut, never rounded up: three quarter shares of $0.000002
               -- rounded would leave the largest share below zero.
               trunc((u.cost_usd * q.pct / 100)::numeric, 6)::numeric(14, 6) AS part_usd,
               floor(COALESCE(u.tokens, 0) * q.pct / 100)::bigint AS part_tokens
          FROM (
            -- Own choice.
            SELECT u.project_id, 100::numeric AS pct,
                   CASE WHEN u.project_id IS NOT NULL AND u.project_basis IS NULL THEN 'before-basis'
                        ELSE 'own-tag' END AS basis,
                   NULL::uuid AS assignment_id,
                   NULL::text AS activity
             WHERE u.project_id IS NOT NULL OR u.project_basis = 'person-none'
            UNION ALL
            -- Nothing applies.
            SELECT NULL::uuid, 100::numeric, 'none', NULL::uuid, NULL::text
             WHERE u.project_id IS NULL AND u.project_basis IS DISTINCT FROM 'person-none'
               AND e.shares IS NULL
            UNION ALL
            -- The effective row's shares, each ending with its project.
            SELECT CASE WHEN x.ended THEN NULL ELSE (s->>'p')::uuid END,
                   (s->>'pct')::numeric,
                   CASE WHEN x.ended THEN 'none' ELSE s->>'b' END,
                   CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN (s->>'src')::uuid END,
                   CASE WHEN s->>'b' = 'assigned' AND NOT x.ended THEN s->>'act' END
              FROM jsonb_array_elements(e.shares) s
              LEFT JOIN project pr ON pr.id = (s->>'p')::uuid
             CROSS JOIN LATERAL (
               SELECT COALESCE(u.day > (pr.end_date AT TIME ZONE 'UTC')::date, false) AS ended
             ) x
             WHERE e.shares IS NOT NULL
            UNION ALL
            -- What the shares leave (a split partly frozen, or a share dropped).
            SELECT NULL::uuid, 100 - t.total, 'none', NULL::uuid, NULL::text
              FROM (SELECT SUM((s->>'pct')::numeric) AS total FROM jsonb_array_elements(e.shares) s) t
             WHERE e.shares IS NOT NULL AND t.total < 100
          ) q
      ) p
  ) sh;

COMMENT ON VIEW v_resolved_usage IS
  'v_complete_usage with the Count everyone ladder applied once (issue 676): project and basis (own-tag, before-basis, own-default, assigned, none) per row, split shares exact, provisional sessions left out. Project figures and basis splits read this or usage_rollup_daily, which is built from it. Usage lens only: no bill or chargeback reads it.';
-- The same rows under the current-organisation lens (0162's projection), for
-- raw-grain reports that group or scope by placement.
CREATE VIEW v_resolved_usage_current WITH (security_invoker = true) AS
SELECT u.teammate_id,
       CASE WHEN t.id IS NULL THEN u.region_id ELSE t.region_id END AS region_id,
       CASE WHEN t.id IS NULL THEN u.org_unit_id ELSE t.org_unit_id END AS org_unit_id,
       CASE WHEN t.id IS NOT NULL AND u.usage_provenance = 'provider-usage'
            THEN c.cost_owning_unit_id ELSE u.cost_owning_unit_id END AS cost_owning_unit_id,
       u.project_id, u.tool, u.ts_event, u.cost_usd, u.tokens, u.model, u.token_type,
       u.identity_state, u.usage_provenance, u.activity, u.model_gap_reason,
       u.basis, u.assignment_id, u.share_pct, u.share_rank, u.own_project_id
  FROM v_resolved_usage u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;

COMMENT ON VIEW v_resolved_usage_current IS
  'v_resolved_usage with v_complete_usage_current''s current-placement projection (0162). Figures about a unit''s people follow each person''s current placement, never the project, so assigned usage stays in the person''s own Business Unit.';

-- ── 3. The rollup carries the basis ─────────────────────────────────────────
-- Every existing row reads 'before-basis' until the full rebuild asked for in
-- 0201 has passed its day: for that time a figure by basis is not complete
-- (untagged rows are not yet 'none'). The check is added NOT VALID so this
-- transaction's exclusive lock is not held for a scan of the whole rollup;
-- 0201 validates it.
ALTER TABLE usage_rollup_daily
  ADD COLUMN basis text NOT NULL DEFAULT 'before-basis',
  ADD COLUMN assignment_id uuid;
ALTER TABLE usage_rollup_daily
  ADD CONSTRAINT usage_rollup_daily_basis_chk
  CHECK (basis IN ('before-basis', 'own-tag', 'own-default', 'assigned', 'none')) NOT VALID;

COMMENT ON COLUMN usage_rollup_daily.basis IS
  'How the row''s usage got its project (issue 676): own-tag (the person, including "not on a project"), before-basis (tagged before this release), own-default, assigned, none ("not broken down yet"). From v_resolved_usage.';
COMMENT ON COLUMN usage_rollup_daily.assignment_id IS
  'The assignment that placed the usage, on assigned rows; NULL otherwise (issue 676).';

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
       u.assignment_id
  FROM usage_rollup_daily u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;
