-- 0177 — a provisional device's sessions are not counted beside the provider's day (#678).
--
-- A company-enrolled device (the no-login enrol path, server/auth/enroll-provision.ts)
-- writes its sessions on a provisional STAND-IN teammate whose email is the email the
-- device claimed. The provider's report for the same human binds to the REAL teammate,
-- and the rest-of-day reconcile subtracts device usage on the same teammate id only,
-- so the real person's rest-of-day row is the whole provider day. Arm 1 carried the
-- stand-in's sessions with no identity filter, so every reader that did not pass
-- excludeProvisional counted that usage twice (estate, region, Business Unit, the
-- rollup and everything built on it).
--
-- The rule, applied here once so no reader can forget it: a provisional session is
-- left out of the lane when the person its device claims already has a rest-of-day
-- row (unaccounted_usage) for that UTC day and tool. That row is the provider's day
-- for the real person, and it contains the device's usage, because the reconcile
-- subtracts device usage on the real person's id only. Keying on the rest-of-day row
-- rather than on the provider fact means the sessions stay visible until the
-- reconcile has written the row that replaces them (no transient dip), and the probe
-- is one unique-index lookup (unaccounted_usage (teammate_id, day, tool)) plus a probe
-- that the provider day still backs it: a row kept after its provider day disappeared
-- (a tagged or dismissed orphan) does not count.
--
-- Self-billed sessions (billing_lane = 'self-billed', mig 0119) are never in the
-- provider's day, so they are never left out: a $10 provider day plus $4 of personal
-- subscription use on a provisional device totals $14.
--
-- Without a rest-of-day row the session is still the only evidence, so it stays (as
-- provisional, for the readers that disclose provisional spend). After confirm the
-- sessions are on the real teammate and confirmed, their rest-of-day rows are
-- recomputed (server/auth/confirm-instance.ts and the recompute queue below), and
-- this predicate no longer applies.
--
-- Tokens follow the row, as dollars do: on a tool whose provider day carries no
-- token measure (Copilot reports requests), a provisional session left out here
-- shows no tokens for that day until it is confirmed.
--
-- The claimed email is unverified. The only thing it can do here is hide the stand-in's
-- own provisional sessions on days the named person has provider usage; it cannot add,
-- move or reveal anyone's usage.
--
-- The view is 0159's definition verbatim except for that one predicate at the end of
-- arm 1. The probe reads teammate_email_unique_real (0067, lower(email) WHERE NOT
-- provisional) and the unaccounted_usage key, and only runs for provisional rows.
--
-- Also here:
--   * unaccounted_recompute_request, the durable queue of (person, day span) whose
--     rest-of-day rows must be recomputed beyond the scheduled 35-day window. Confirm
--     writes it in its own transaction; the usage-reconciliation worker drains it.
--   * One-off heals: every teammate holding provisional rows gets a full rollup
--     rebuild (the view changed for days the rollup's trailing window no longer
--     revisits), and every person who already confirmed a provisional device gets a
--     recompute request for the span of those sessions.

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
  -- The arm-3 per-model observed operand: provider_usage_fact COST rows,
  -- model NOT NULL, aggregated ACROSS sources for the (teammate, day, tool)
  -- key (mig 0121's index), carrying its per-key total as a window aggregate
  -- (0126 D1). Measure exclusivity (0118 measure_chk) makes the plain SUMs
  -- safe: SUM(cost_usd) sees only cost rows, the FILTERed token sum sees only
  -- token rows — a github MODEL row (requests-only) contributes neither and
  -- is dropped by the usd/tokens gate below; github money (model NULL, mig
  -- 0120) never enters at all. btrim mirrors the S1 writer (D9).
  arm3_fact_model_keyed AS NOT MATERIALIZED (
    SELECT
      fm.teammate_id, fm.day, fm.tool, fm.model, fm.usd, fm.tokens,
      SUM(fm.usd) OVER (PARTITION BY fm.teammate_id, fm.day, fm.tool)
        ::numeric(14, 6) AS key_usd
    FROM (
      SELECT
        f.teammate_id,
        f.date AS day,
        f.tool,
        btrim(f.model) AS model,
        COALESCE(SUM(f.cost_usd), 0)::numeric(14, 6) AS usd,
        COALESCE(
          SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
            FILTER (WHERE f.cost_type IS NULL),
          0
        )::bigint AS tokens
      FROM provider_usage_fact f
      WHERE f.model IS NOT NULL
        AND f.teammate_id IS NOT NULL
        AND f.tool IN (
          'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
          'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
        )
      GROUP BY f.teammate_id, f.date, f.tool, btrim(f.model)
    ) fm
  ),
  -- The per-key fact totals the arm-3b overrun guard and remainder read —
  -- the SAME predicates, aggregated at key grain directly (see header).
  arm3_fact_key AS NOT MATERIALIZED (
    SELECT
      f.teammate_id,
      f.date AS day,
      f.tool,
      COALESCE(SUM(f.cost_usd), 0)::numeric(14, 6) AS fact_usd,
      COALESCE(
        SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
          FILTER (WHERE f.cost_type IS NULL),
        0
      )::bigint AS fact_tokens
    FROM provider_usage_fact f
    WHERE f.model IS NOT NULL
      AND f.teammate_id IS NOT NULL
      AND f.tool IN (
        'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
        'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
      )
    GROUP BY f.teammate_id, f.date, f.tool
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
        JOIN unaccounted_usage rest
          ON rest.teammate_id = rt.id
         AND rest.day = (ar.ts_event AT TIME ZONE 'UTC')::date
         AND rest.tool = ar.tool
       WHERE st.id = ar.teammate_id
         AND st.provisional
         -- A rest-of-day row stands for a provider day only while one backs it:
         -- when a provider day disappears, a tagged or dismissed row is kept
         -- (at zero cost, possibly with a token residual), and the sessions are
         -- then the only evidence again. So the provider day itself must still
         -- be there, by dollars or tokens (a fully accounted day is still backed).
         AND EXISTS (
           SELECT 1 FROM v_teammate_usage_daily vtd
            WHERE vtd.teammate_id = rest.teammate_id
              AND vtd.day = rest.day
              AND vtd.tool = rest.tool
              AND (vtd.usage_usd > 0 OR COALESCE(vtd.tokens, 0) > 0)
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
  -- Guarded: a key whose facts overrun its authoritative vtd total emits NO
  -- fan-out (see arm 3b). Equality is NOT an overrun — a fully-modelled day
  -- fans out completely and emits no NULL row at all. 0126: the guard reads
  -- the window-carried key_usd (≡ the old fk.fact_usd) off the ONE joined
  -- relation.
  SELECT
    vtd.teammate_id, vtd.region_id, vtd.org_unit_id, vtd.cost_owning_unit_id, NULL::uuid AS project_id, vtd.tool,
    (vtd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    fm.usd AS cost_usd, fm.tokens,
    fm.model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,                        -- 0113: untaggable ⇒ no activity axis
    NULL::text AS model_gap_reason
  FROM v_teammate_usage_daily vtd
  JOIN arm3_fact_model_keyed fm
    ON fm.teammate_id = vtd.teammate_id AND fm.day = vtd.day AND fm.tool = vtd.tool
  WHERE vtd.usage_usd > 0
    AND fm.key_usd <= vtd.usage_usd
    AND (fm.usd > 0 OR fm.tokens > 0)
    -- INGEST_ONLY_USAGE_TOOLS (shared/usage/surface.ts) — MUST match exactly
    -- (pinned by tests/unit/usage/surface.test.ts's migration-0101 block).
    AND vtd.tool IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
  UNION ALL
  -- ── Arm 3b (provider-usage) — the remainder / overrun row (D5, r1-H3) ──────
  -- Normal: emitted when the cost remainder OR the token remainder is positive
  -- (0125 — a cost-exact day whose facts carry fewer tokens than vtd still
  -- reconciles its tokens through a $0 remainder row). Copilot-agent money
  -- lands here WHOLE — github money rows carry no model, so its fan-out Σ is 0.
  -- Overrun: still decided on COST alone (no token-overrun state — calibration
  -- rule): the WHOLE day, unfanned, 'provider-revision-drift'.
  -- Σ per key = vtd.usage_usd in every case, and Σ tokens per key = vtd.tokens.
  SELECT
    vtd.teammate_id, vtd.region_id, vtd.org_unit_id, vtd.cost_owning_unit_id, NULL::uuid AS project_id, vtd.tool,
    (vtd.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    CASE WHEN COALESCE(fk.fact_usd, 0) > vtd.usage_usd
         THEN vtd.usage_usd
         ELSE GREATEST(0, vtd.usage_usd - COALESCE(fk.fact_usd, 0))::numeric(14, 6)
    END AS cost_usd,
    CASE WHEN COALESCE(fk.fact_usd, 0) > vtd.usage_usd
         THEN COALESCE(vtd.tokens, 0)::bigint
         ELSE GREATEST(0, COALESCE(vtd.tokens, 0) - COALESCE(fk.fact_tokens, 0))::bigint
    END AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,                        -- 0113: untaggable ⇒ no activity axis
    CASE WHEN COALESCE(fk.fact_usd, 0) > vtd.usage_usd THEN 'provider-revision-drift'
         WHEN vtd.tool = 'copilot-agent' THEN 'provider-day-grain'
         ELSE 'surface-remainder'
    END AS model_gap_reason
  FROM v_teammate_usage_daily vtd
  LEFT JOIN arm3_fact_key fk
    ON fk.teammate_id = vtd.teammate_id AND fk.day = vtd.day AND fk.tool = vtd.tool
  WHERE vtd.usage_usd > 0
    AND vtd.tool IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
    AND (COALESCE(fk.fact_usd, 0) > vtd.usage_usd
         OR vtd.usage_usd - COALESCE(fk.fact_usd, 0) > 0
         OR COALESCE(vtd.tokens, 0) - COALESCE(fk.fact_tokens, 0) > 0);

-- ── The rest-of-day recompute queue (#678) ──────────────────────────────────
CREATE TABLE unaccounted_recompute_request (
  teammate_id uuid PRIMARY KEY REFERENCES teammate(id),
  first_day date NOT NULL,
  last_day date NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT unaccounted_recompute_request_span_chk CHECK (first_day <= last_day)
);

ALTER TABLE unaccounted_recompute_request ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON unaccounted_recompute_request FROM PUBLIC;
-- The usage_rollup_refresh policy (0136): the queue exposes no usage, and its only
-- power is "recompute this person's rest-of-day rows", idempotent when nothing changed.
CREATE POLICY unaccounted_recompute_request_write_scope ON unaccounted_recompute_request
  FOR ALL
  USING (
    current_setting('app.user_role', true) IN ('global-finops', 'platform-admin', 'admin')
    OR teammate_id::text = current_setting('app.user_teammate_id', true)
  );

COMMENT ON TABLE unaccounted_recompute_request IS
  'People whose unaccounted_usage (rest-of-day) rows must be recomputed over a day span the scheduled 35-day reconcile does not reach, e.g. after a provisional device is confirmed (#678). Written by confirm-instance; drained by the usage-reconciliation worker; delete-after-recompute on an unchanged requested_at.';

-- ── One-off heals ───────────────────────────────────────────────────────────
-- The view changed for provisional rows of any age; the rollup's trailing window
-- revisits only 41 days, so rebuild the full history of every stand-in holding them.
INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
SELECT DISTINCT ar.teammate_id, statement_timestamp()
  FROM attribution_record ar
 WHERE ar.identity_state = 'provisional'
ON CONFLICT (teammate_id) DO UPDATE SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp());

-- Devices confirmed before this fix left whole-day rest-of-day rows beside their
-- sessions on days older than the reconcile window. Queue each such person's span.
INSERT INTO unaccounted_recompute_request (teammate_id, first_day, last_day, requested_at)
SELECT ar.teammate_id,
       MIN((ar.ts_event AT TIME ZONE 'UTC')::date),
       MAX((ar.ts_event AT TIME ZONE 'UTC')::date),
       statement_timestamp()
  FROM attribution_record ar
 WHERE ar.instance_id IN (
         SELECT ae.subject_id FROM audit_event ae
          WHERE ae.event_type = 'instance-confirmed' AND ae.subject_kind = 'instance'
       )
 GROUP BY ar.teammate_id
ON CONFLICT (teammate_id) DO UPDATE SET
  first_day = LEAST(unaccounted_recompute_request.first_day, EXCLUDED.first_day),
  last_day = GREATEST(unaccounted_recompute_request.last_day, EXCLUDED.last_day),
  requested_at = GREATEST(unaccounted_recompute_request.requested_at + interval '1 microsecond', statement_timestamp());
