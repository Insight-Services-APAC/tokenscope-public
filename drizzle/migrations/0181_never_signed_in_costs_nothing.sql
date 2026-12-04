-- 0181 — a person who has never signed in costs nothing per person (issue 673, rule P1/P2).
--
-- docs/design/ideas/m365-copilot-credits/performance.md sections 1 and 1a. Most
-- people in an estate never open TokenScope. Until now each of them was treated
-- as a user: every provider-reported day of Claude Code or Copilot became a
-- taggable "rest of day" row (unaccounted_usage, plus per-model children),
-- recomputed for everyone every two hours. Nobody can tag for a person who has
-- never opened the product, so those rows bought nothing, and at 14,000 people
-- they are what the reconciliation and the rollup could not carry.
--
-- 1. TWO FACTS ON THE PERSON (the columns: 0180)
--      signed_in_at        when the person first signed in (NULL = never).
--      device_confirmed_at when the person first had a confirmed device.
--    "Breaks their usage down" = either is set. Taggable rows follow that.
--    Inbox items, alerts and the other per-person side effects follow
--    signed_in_at alone (rule P2; in code, not here).
--    Both are written by the product from now on (server/auth/first-use.ts) and
--    back-filled here once, from evidence that the person acted:
--      device_confirmed_at: the person's earliest confirmed device. Every
--        confirmed device was enrolled or confirmed by its owner while signed in
--        (emit-provision.ts needs a bearer; confirm-instance.ts needs a session).
--      signed_in_at: the earliest of (a) an audit event the person themselves
--        caused through an interactive door (sign-in, consent, a setting they
--        changed, a tag they made), never one recorded while someone was acting
--        as them; (b) a credential issued to them; (c) their first confirmed
--        device. A provisional stand-in is never a person and is never flagged.
--    Someone who signed in but left none of that evidence (provisioned from the
--    directory, only ever read pages) is not flagged here. They are flagged on
--    their next request (first-use.ts), and their days become taggable again
--    then: the rows this removes for them are re-derivable. Until that request
--    they get no per-person inbox item (an untagged-backlog reminder, a velocity
--    warning). Items routed to admins are not subject to this at all
--    (server/notifications/dispatch.ts), so no operations page is lost to it.
--
-- 2. THE TAGGABLE ROWS OF PEOPLE WHO DO NOT BREAK THEIR USAGE DOWN ARE REMOVED
--    Only rows nobody decided anything about (no project, no activity, not
--    dismissed). A decided row is kept, and the view still reads it.
--
-- 3. THE VIEW READS THEIR DAYS FROM THE PROVIDER, ONCE
--    v_complete_usage's provider arm (arm 3: usage_provenance 'provider-usage')
--    used to carry only the tools that can never be tagged (the chat app, the
--    coding agent). It now also carries a provider-reported day of ANY tool when
--      the person has neither fact set, AND
--      no rest-of-day row exists for that (person, day, tool).
--    Never counted twice, by key and by fact:
--      has a rest-of-day row         -> sessions + rest of day (arms 1 and 2), as before;
--      no row, breaks usage down     -> sessions only, until the reconciliation
--                                       writes the row. This is unchanged and it is
--                                       an UNDER-count for up to one reconciliation
--                                       cadence: the part of a new provider day that
--                                       no device saw is not in the lane yet;
--      no row, does not break it down-> the provider's day (arm 3).
--    The provider's day and the rest-of-day row can therefore never both be in
--    the lane for the same key, and a person whose device covers a whole day
--    (a zero rest-of-day row) is not counted again from the provider.
--
--    What moves: for those people, Claude Code and Copilot days change from
--    'api-reconciled' with no Business Unit to 'provider-usage' homed to the
--    person (their current Business Unit under the current-org lens, 0162). So
--    they leave "untagged" and show in their Business Unit's burn as usage that
--    is not broken down yet. Estate and region totals do not change. Bills and
--    chargeback do not read this view.
--
--    One thing that can raise a total: a provider day that never had a
--    rest-of-day row (older than the reconciliation ever reached, for instance a
--    historical re-pull) was missing from usage. For people who do not break
--    their usage down it is now counted. That is the lane becoming complete, not
--    money appearing twice.
--
-- 4. THE UNCONFIRMED-DEVICE RULE (0177/0179) FOLLOWS
--    A provisional device's sessions were left out when the person it claims has
--    a rest-of-day row backed by the provider's day. A person who has never
--    signed in no longer has that row; their provider day is in the lane through
--    arm 3 instead. So the rule now reads: left out when the provider's day backs
--    it AND (the person has a rest-of-day row OR the person does not break their
--    usage down). Asked by key, as 0179 established.
--
-- 5. ARM 3 READS THE PROVIDER LANE BY KEY
--    Arm 3 joined the provider's days to two pre-aggregations of
--    provider_usage_fact that no window predicate could reach (the day reaches
--    the provider-day side only), so every read re-aggregated every fact row of
--    the listed tools: 0.7 to 1.5 s each at 2.5 million fact rows, on every
--    rollup chunk and every report that reads the view. With every tool now
--    eligible that would be the whole table. The two CTEs are replaced by LATERAL
--    lookups on (teammate_id, date, tool), served by
--    provider_usage_fact_teammate_date_tool_idx. Same rows, same arithmetic.
--
-- 6. THE ROLLUP IS REBUILT, IN 0182
--    usage_rollup_daily is derived from this view and the view's rows changed for
--    all history. It is rebuilt from the view by the next file, in its own
--    transaction, so the rebuild holds a lock on the rollup only.
--
-- LOCKS. This file takes row locks on the people it flags and the rows it
-- removes, and replaces a view. It does not lock `teammate` against readers.
--
-- Output columns of the view are unchanged.

-- ── Back-fill ────────────────────────────────────────────────────────────────
UPDATE teammate t
   SET device_confirmed_at = d.first_at
  FROM (
    SELECT ia.teammate_id, MIN(ia.ts_start) AS first_at
      FROM instance_attestation ia
     WHERE ia.identity_state = 'confirmed'
     GROUP BY ia.teammate_id
  ) d
 WHERE d.teammate_id = t.id
   AND NOT t.provisional;

UPDATE teammate t
   SET signed_in_at = e.first_at
  FROM (
    SELECT ev.teammate_id, MIN(ev.at) AS first_at
      FROM (
        -- (a) What the person did themselves, through a door that needs a session.
        SELECT ae.actor_teammate_id AS teammate_id, ae.ts_recorded AS at
          FROM audit_event ae
         WHERE ae.actor_teammate_id IS NOT NULL
           AND ae.impersonator_oid IS NULL
           AND (
             ae.actor_system IN (
               'oidc-callback', 'oauth', 'me', 'me-identities', 'me-unaccounted-assign',
               'me-sessions-assign', 'inbox', 'admin', 'admin-ui', 'reports-export',
               'setup-redeem', 'mcp-provision-emit', 'mcp-tag-session'
             )
             -- The development sign-in of an environment that has no other.
             OR (ae.actor_system = 'dev-login' AND ae.event_type = 'dev-login')
           )
        UNION ALL
        -- (b) A credential issued to the person: issuing one needs their consent.
        SELECT ot.teammate_id, ot.access_issued_at
          FROM oauth_token ot
         WHERE ot.teammate_id IS NOT NULL
        UNION ALL
        -- (c) Their first confirmed device.
        SELECT ia.teammate_id, ia.ts_start
          FROM instance_attestation ia
         WHERE ia.identity_state = 'confirmed'
      ) ev
     WHERE ev.at IS NOT NULL
     GROUP BY ev.teammate_id
  ) e
 WHERE e.teammate_id = t.id
   AND NOT t.provisional;

-- ── The taggable rows nobody can tag ─────────────────────────────────────────
-- Children go with their parents (ON DELETE CASCADE, 0123).
DO $$
DECLARE
  removed bigint;
  people bigint;
BEGIN
  SELECT COUNT(*) INTO people
    FROM teammate t
   WHERE NOT t.provisional AND t.signed_in_at IS NULL AND t.device_confirmed_at IS NULL;
  DELETE FROM unaccounted_usage u
   USING teammate t
   WHERE t.id = u.teammate_id
     AND t.signed_in_at IS NULL
     AND t.device_confirmed_at IS NULL
     AND u.project_id IS NULL
     AND u.activity IS NULL
     AND u.dismissed_at IS NULL;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RAISE NOTICE '0180: % people have neither signed in nor a confirmed device; % untagged rest-of-day rows removed (their days are now read from the provider lane)', people, removed;
END
$$;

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
    NULL::text AS model_gap_reason                 -- 0124: a named model has no gap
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
    NULL::text AS model_gap_reason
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
    COALESCE(uu.model_gap_reason, 'unmodelled-provider-cost') AS model_gap_reason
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
    NULL::text AS model_gap_reason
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
    END AS model_gap_reason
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
