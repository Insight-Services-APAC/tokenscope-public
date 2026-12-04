-- 0202 — Microsoft 365 Copilot per person: credits, sessions and limits (issue
-- 709; docs/design/ideas/agent365-vision/spec.md C2, m365-copilot-credits/spec.md
-- section 5 and performance.md P1 to P12).
--
-- BEHIND THE m365-copilot PREVIEW SWITCH, and off means absent where data is
-- READ: the one place Microsoft usage enters the product's usage lens is
-- v_complete_usage, and every Microsoft row there is gated on m365_usage_on().
-- Off, the view returns exactly what it returned before this migration, so the
-- rollups rebuilt from it, every report, every budget and every export are
-- unchanged (tests/integration/preview/preview-switches.test.ts). Additive only.
--
-- MICROSOFT'S OWN LANE, NOT provider_usage_fact (PO, A-0015, 21 Nov 2026). The
-- performance design put these person-days in provider_usage_fact. Six readers
-- of that table would have misread a credit row (the billed drivers axis, which
-- treats an unknown provider as billed; tier exposure; teammate freshness; the
-- reconciliation's model typing; the provider-day detail; archive
-- verification), so each would have needed its own switch filter. Here nothing
-- old reads m365_person_day: usage reaches budgets and Business Units only
-- through v_complete_usage and the rollups built from it. Do not move these
-- rows into provider_usage_fact.
--
-- USAGE, NOT BILLING. These are section A figures ("show me"): what each
-- person used, billable use only (Microsoft's per-person records leave out
-- non-billable activity, D5). Whether any Microsoft amount is chargeable is
-- decided where the billed axis is built, never by the table it sits in.
--
-- CREDITS ARE THE STORED FACT (D2). Dollars are the admin's price for the
-- day's calendar month (m365_credit_usd), worked out when read; an unpriced
-- month carries its credits and $0 dollars, and every reader that shows money
-- says the month is not priced (D11). credits is carried through
-- v_complete_usage, v_resolved_usage and both rollups for that reason.

-- ── Functions ───────────────────────────────────────────────────────────────
-- Whether Microsoft usage may be read. The 0178 switch row; no row is off.
CREATE FUNCTION m365_usage_on() RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE((SELECT s.m365_copilot FROM public.preview_feature_setting s WHERE s.key = 'policy'), false)
$$;
REVOKE ALL ON FUNCTION m365_usage_on() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION m365_usage_on() TO PUBLIC;

-- The admin's dollars per credit for a UTC day: the live plain credit price of
-- the newest month on or before the day's month (server/m365/prices.ts
-- priceFor, without a funding class: Microsoft's per-person records carry
-- none). NULL when no price applies.
CREATE FUNCTION m365_credit_usd(d date) RETURNS numeric
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p.usd_per_unit
    FROM public.m365_price p
   WHERE p.kind = 'credit'
     AND p.funding_class IS NULL
     AND p.retired_at IS NULL
     AND p.effective_month <= date_trunc('month', d)::date
   ORDER BY p.effective_month DESC
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION m365_credit_usd(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION m365_credit_usd(date) TO PUBLIC;

-- ── The lane: one row per person and UTC day ────────────────────────────────
-- From userUsageRecords (one completed UTC day, billable use only). Written for
-- everyone Microsoft names with use, signed in or not (P1: one small row per
-- day and nothing else for a person who never signed in). Placement is stamped
-- at write, as actual_spend stamps it. Month partitions through 2027-12 and a
-- default; ensure_monthly_partitions keeps three months ahead. Retention is the
-- P12 floor (13 months, a dial; the archiver is off until #699).
CREATE TABLE m365_person_day (
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  day date NOT NULL,
  credits numeric(20, 4) NOT NULL,
  session_count integer,
  region_id uuid,
  org_unit_id uuid,
  cost_owning_unit_id uuid,
  pulled_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT m365_person_day_pkey PRIMARY KEY (teammate_id, day),
  CONSTRAINT m365_person_day_credits_chk CHECK (credits >= 0),
  CONSTRAINT m365_person_day_sessions_chk CHECK (session_count IS NULL OR session_count >= 0)
) PARTITION BY RANGE (day);
DO $$
DECLARE
  m date := date '2025-06-01';
  part text;
BEGIN
  WHILE m < date '2028-01-01' LOOP
    part := 'm365_person_day_' || to_char(m, 'YYYY_MM');
    EXECUTE format('CREATE TABLE %I PARTITION OF m365_person_day FOR VALUES FROM (%L) TO (%L)',
                   part, m, (m + interval '1 month')::date);
    EXECUTE format('ALTER TABLE %I SET (autovacuum_vacuum_insert_scale_factor = 0.05)', part);
    m := (m + interval '1 month')::date;
  END LOOP;
END $$;
CREATE TABLE m365_person_day_default PARTITION OF m365_person_day DEFAULT;
CREATE INDEX m365_person_day_day_idx ON m365_person_day (day);
-- The views' window predicate reaches this table as an instant on the UTC day
-- (v_complete_usage arm 3c's ts_event), which neither prunes partitions nor uses
-- the plain day index: this one serves it, as 0126's do for the other lanes.
CREATE INDEX m365_person_day_day_utc_idx ON m365_person_day ((day::timestamp AT TIME ZONE 'UTC'));
-- A Business Unit's people this month (server/m365/limit-count.ts unitLimitCount).
CREATE INDEX m365_person_day_unit_idx ON m365_person_day (cost_owning_unit_id, day);
COMMENT ON TABLE m365_person_day IS
  'Microsoft 365 Copilot credits per person and UTC day (issue 709), billable use only. Section A usage: chargeability is decided where the billed axis is built, never by this table. Read only through v_complete_usage (and the person''s own Microsoft card and the company view); not provider_usage_fact, whose readers would misread credit rows (PO, A-0015).';

-- Which TokenScope person each Microsoft user id is. A person signed in has
-- their Entra object id as entra_oid, but one created from a report (a bill, or
-- this one) holds a placeholder, and one human may hold two accounts: the id
-- the session and balance reads need is kept here, found once.
CREATE TABLE m365_person_map (
  ms_user_id text PRIMARY KEY,
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  mapped_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX m365_person_map_teammate_idx ON m365_person_map (teammate_id);

-- Pull state of the per-person report, one row per UTC day: the same states as
-- m365_service_day (provisional, complete, missing, unavailable).
CREATE TABLE m365_user_day (
  day date PRIMARY KEY,
  state text NOT NULL,
  pull_hash text,
  agree_count integer NOT NULL DEFAULT 0,
  first_missing_at timestamptz,
  people integer,
  credits numeric(20, 4),
  -- People Microsoft named that the ramp did not ingest yet (a dial).
  not_ingested integer NOT NULL DEFAULT 0,
  not_ingested_credits numeric(20, 4) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT m365_user_day_state_chk CHECK (state IN ('provisional', 'complete', 'missing', 'unavailable'))
);

-- Session reads per person-day (review F10): the carry-over queue and its
-- outcome. pending: over the fetch dial, not read yet. done: read; overrun when
-- the kept sessions added up to more than the day (then none is used, D7).
-- services: the day's per-service credits from the same read, for limits.
CREATE TABLE m365_detail_fetch (
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  day date NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  day_credits numeric(20, 4) NOT NULL,
  -- The Microsoft user ids that reported the day (usually one).
  ms_user_ids text[] NOT NULL,
  overrun boolean NOT NULL DEFAULT false,
  services jsonb,
  detail_hash text,
  fetched_at timestamptz,
  CONSTRAINT m365_detail_fetch_pkey PRIMARY KEY (teammate_id, day),
  CONSTRAINT m365_detail_fetch_state_chk CHECK (state IN ('pending', 'done', 'missing'))
);
CREATE INDEX m365_detail_fetch_pending_idx ON m365_detail_fetch (day_credits DESC) WHERE state = 'pending';
-- Detail Microsoft did not have, asked again daily for 14 days (server/workers/m365-people-pull.ts).
CREATE INDEX m365_detail_fetch_missing_idx ON m365_detail_fetch (day) WHERE state = 'missing';
-- Overrun days this month, for Admin, Diagnostics (server/m365/person-diagnostics.ts).
CREATE INDEX m365_detail_fetch_overrun_idx ON m365_detail_fetch (day) WHERE overrun;

-- Sessions over the ask dial, for people who break their usage down (P1).
-- Keyed on Microsoft's row id within the person's day (stable across reads; a
-- session crossing midnight is one row per day). Tagged like a Claude session.
CREATE TABLE m365_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  day date NOT NULL,
  ms_row_id text NOT NULL,
  source_session_id text,
  credits numeric(20, 4) NOT NULL,
  first_at timestamptz,
  last_at timestamptz,
  project_id uuid REFERENCES project(id) ON DELETE SET NULL,
  activity text,
  project_basis text,
  tagged_at timestamptz,
  tagged_by uuid REFERENCES teammate(id) ON DELETE SET NULL,
  dismissed_at timestamptz,
  dismissed_credits numeric(20, 4),
  dismissed_cost_usd numeric(14, 6),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT m365_session_key UNIQUE (teammate_id, day, ms_row_id),
  CONSTRAINT m365_session_credits_chk CHECK (credits >= 0),
  CONSTRAINT m365_session_basis_chk CHECK (project_basis IS NULL OR project_basis IN ('person-tag', 'person-none'))
);
CREATE INDEX m365_session_day_idx ON m365_session (day, teammate_id);
CREATE INDEX m365_session_project_idx ON m365_session (project_id, day) WHERE project_id IS NOT NULL;

-- The rest-of-day row keeps its credits, so a price change re-costs it (D2).
ALTER TABLE unaccounted_usage ADD COLUMN credits numeric(20, 4);
COMMENT ON COLUMN unaccounted_usage.credits IS
  'Microsoft 365 Copilot only (tool m365-copilot, issue 709): the day''s credits less its kept sessions. cost_usd is credits at the month''s price, rewritten when the price changes. NULL for every other tool.';

-- ── Limits (C2; PO A-0014, A-0016) ──────────────────────────────────────────
-- Read once a day. Kept: each policy, the services it governs, and who falls
-- under it; never group names or any membership beyond that.
CREATE TABLE m365_policy (
  id text PRIMARY KEY,
  kind text NOT NULL,
  display_name text,
  status text,
  -- NULL: unlimited.
  period_limit numeric(20, 4),
  per_user_limit numeric(20, 4),
  read_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT m365_policy_kind_chk CHECK (kind IN ('all-users', 'selected-groups'))
);
CREATE TABLE m365_policy_service (
  policy_id text NOT NULL REFERENCES m365_policy(id) ON DELETE CASCADE,
  service_id text NOT NULL,
  enabled boolean NOT NULL,
  PRIMARY KEY (policy_id, service_id)
);
-- Who a selected-groups policy covers, by person (its groups' transitive
-- members who are TokenScope people). All-users policies cover everyone and
-- have no rows here.
CREATE TABLE m365_policy_member (
  policy_id text NOT NULL REFERENCES m365_policy(id) ON DELETE CASCADE,
  teammate_id uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  PRIMARY KEY (policy_id, teammate_id)
);
CREATE INDEX m365_policy_member_person_idx ON m365_policy_member (teammate_id);
-- One row: how the last policy read went. policies: never | ok | denied |
-- failed; groups: none (no selected-groups policy) | ok | denied | failed.
CREATE TABLE m365_policy_read (
  key text PRIMARY KEY DEFAULT 'policy' CHECK (key = 'policy'),
  policies text NOT NULL DEFAULT 'never',
  groups text NOT NULL DEFAULT 'none',
  read_at timestamptz,
  detail text,
  CONSTRAINT m365_policy_read_policies_chk CHECK (policies IN ('never', 'ok', 'denied', 'failed')),
  CONSTRAINT m365_policy_read_groups_chk CHECK (groups IN ('none', 'ok', 'denied', 'failed'))
);

-- What a person has left, read from Microsoft when they open My usage and kept
-- 15 minutes (P6). Never read for everyone.
CREATE TABLE m365_balance_cache (
  teammate_id uuid PRIMARY KEY REFERENCES teammate(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL,
  outcome text NOT NULL,
  payload jsonb,
  CONSTRAINT m365_balance_cache_outcome_chk CHECK (outcome IN ('ok', 'missing', 'denied', 'failed'))
);

-- The dials (D7) and the ramp (performance.md: 1,000, 5,000, all). One row;
-- no row means the defaults.
CREATE TABLE m365_people_setting (
  key text PRIMARY KEY DEFAULT 'policy' CHECK (key = 'policy'),
  fetch_dial numeric(20, 4) NOT NULL DEFAULT 2500,
  ask_dial numeric(20, 4) NOT NULL DEFAULT 2500,
  -- People ingested per day, largest first; NULL: everyone.
  ingest_cap integer DEFAULT 1000,
  updated_by uuid REFERENCES teammate(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT m365_people_setting_dials_chk CHECK (fetch_dial > 0 AND ask_dial > 0),
  CONSTRAINT m365_people_setting_cap_chk CHECK (ingest_cap IS NULL OR ingest_cap IN (1000, 5000))
);

ALTER TABLE m365_read_status DROP CONSTRAINT m365_read_status_read_chk;
ALTER TABLE m365_read_status ADD CONSTRAINT m365_read_status_read_chk
  CHECK (read IN ('service', 'funding', 'balance', 'seat_report', 'people', 'sessions', 'policies', 'policy_groups', 'person_balance'));

-- A person's default project may name the tool (count-everyone section 3).
-- The 0199 trigger extends all-tools assignments to it; they place usage only
-- while ai-budget is on (usage_placing), so with it off nothing changes.
INSERT INTO usage_tool (tool) VALUES ('m365-copilot') ON CONFLICT (tool) DO NOTHING;

-- ── The rollups carry credits ───────────────────────────────────────────────
ALTER TABLE usage_rollup_daily ADD COLUMN credits numeric(20, 4) NOT NULL DEFAULT 0;
ALTER TABLE usage_unit_daily ADD COLUMN credits numeric(20, 4) NOT NULL DEFAULT 0;
COMMENT ON COLUMN usage_rollup_daily.credits IS
  'Microsoft 365 Copilot credits in the row (issue 709); 0 for every other tool. Carried so an unpriced month shows as incomplete with its credits, never as $0 of use (D11).';

-- ── Row security (not the boundary: routes check roles and scope in SQL) ─────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['m365_person_day', 'm365_person_map', 'm365_detail_fetch', 'm365_session', 'm365_policy_member', 'm365_balance_cache']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (
      teammate_id::text = current_setting('app.user_teammate_id', true)
      OR current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))$p$, t || '_owner', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['m365_user_day', 'm365_policy', 'm365_policy_service', 'm365_policy_read', 'm365_people_setting']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))$p$, t || '_admin', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT USING (coalesce(current_setting('app.user_role', true), '') <> '')$p$, t || '_read', t);
  END LOOP;
END $$;
-- Report readers see unit figures through v_complete_usage (security_invoker):
-- a region's readers read its people's days, as unaccounted_usage allows.
CREATE POLICY m365_person_day_region ON m365_person_day FOR SELECT USING (
  region_id::text = current_setting('app.user_region_id', true));

-- ── The views ───────────────────────────────────────────────────────────────
-- 0200's definitions, copied from that file with only the Microsoft lines
-- added: the provider_days branch, a credits column on every arm, the switch
-- filter on the Microsoft rest-of-day rows, arm 4 (sessions), and credits split
-- by share in v_resolved_usage. Columns are appended last, so dependants stay.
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
           vtd.region_id, vtd.org_unit_id, vtd.cost_owning_unit_id,
           NULL::numeric(20, 4) AS credits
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
    ar.project_basis,                              -- 0200: how the row got its project
    NULL::numeric(20, 4) AS credits                -- 0202: Microsoft credits (#709)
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
    uu.project_basis,
    NULL::numeric(20, 4) AS credits
  FROM unaccounted_usage uu
  JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = uu.id
  WHERE (uu.cost_usd > 0 OR COALESCE(uu.credits, 0) > 0)
    AND (uu.tool <> 'm365-copilot' OR public.m365_usage_on())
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
    uu.project_basis,
    uu.credits
  FROM unaccounted_usage uu
  LEFT JOIN uu_children c ON c.unaccounted_usage_id = uu.id
  WHERE (uu.cost_usd > 0 OR COALESCE(uu.credits, 0) > 0)
    AND (uu.tool <> 'm365-copilot' OR public.m365_usage_on())
    AND uu.tool NOT IN (
      'copilot-agent', 'claude-ai', 'claude-cowork', 'claude-office',
      'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
    )
    AND (uu.cost_usd - COALESCE(c.child_usd, 0) > 0
         OR COALESCE(uu.tokens, 0) - COALESCE(c.child_tokens, 0) > 0
         OR COALESCE(uu.credits, 0) > 0)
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
    NULL::text AS project_basis,
    NULL::numeric(20, 4) AS credits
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
         WHEN pd.tool IN ('copilot-agent', 'copilot-cli', 'm365-copilot') THEN 'provider-day-grain'
         WHEN pd.tool IN (
           'claude-ai', 'claude-cowork', 'claude-office',
           'claude-chrome', 'claude-design', 'claude-slack', 'claude-other'
         ) THEN 'surface-remainder'
         ELSE 'unmodelled-provider-cost'
    END AS model_gap_reason,
    NULL::text AS project_basis,
    pd.credits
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
     OR COALESCE(pd.tokens, 0) - fk.fact_tokens > 0
  UNION ALL
  -- ── Arm 3c (provider-usage) — Microsoft 365 Copilot person-days (0202, #709) ─
  -- One row per person and UTC day, from Microsoft's own lane (m365_person_day;
  -- never v_teammate_usage_daily, whose finance and Copilot-bill readers must not
  -- see credits). Counted once by key (performance.md P1): the day is here until
  -- the person has a rest-of-day row for it, whoever they are. Dollars are the
  -- admin's price for the day's month (m365_credit_usd); an unpriced month
  -- carries its credits and $0, and the readers say "not priced". Absent while
  -- the m365-copilot switch is off.
  -- Its own arm, not a provider_days branch: Microsoft has no provider_usage_fact
  -- rows, so arm 3a would emit nothing and arm 3b the whole day with no tokens
  -- and 'provider-day-grain', which is what this arm emits, without probing
  -- every provider_usage_fact partition once per person-day (the volume gate
  -- timed the rebuild out on those probes).
  SELECT
    pdm.teammate_id, pdm.region_id, pdm.org_unit_id, pdm.cost_owning_unit_id, NULL::uuid AS project_id,
    'm365-copilot'::text AS tool,
    (pdm.day::timestamp AT TIME ZONE 'UTC') AS ts_event,
    COALESCE(round(pdm.credits * public.m365_credit_usd(pdm.day), 6), 0)::numeric(14, 6) AS cost_usd,
    0::bigint AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'provider-usage'::text AS usage_provenance,
    NULL::text AS activity,
    'provider-day-grain'::text AS model_gap_reason,
    NULL::text AS project_basis,
    pdm.credits
  FROM m365_person_day pdm
  WHERE public.m365_usage_on()
    AND pdm.credits > 0
    AND NOT EXISTS (
      SELECT 1 FROM unaccounted_usage uu
       WHERE uu.teammate_id = pdm.teammate_id
         AND uu.day = pdm.day
         AND uu.tool = 'm365-copilot'
    )
  UNION ALL
  -- ── Arm 4 (api-reconciled) — Microsoft sessions (0202, #709) ───────────────
  -- A Microsoft 365 Copilot session over the ask dial, kept for a person who
  -- breaks their usage down. It plays the part a Claude session plays: the
  -- person tags it, and the day's rest-of-day row (arm 2b) is the day less its
  -- kept sessions, so the two add back to Microsoft's day. A day whose sessions
  -- overran it keeps no session here (m365_detail_fetch.overrun): its rest-of-
  -- day row is the whole day, and the tags stay stored for when it no longer
  -- overruns. Absent while the switch is off.
  SELECT
    s.teammate_id, pdm.region_id, pdm.org_unit_id, pdm.cost_owning_unit_id, s.project_id, 'm365-copilot'::text AS tool,
    COALESCE(s.first_at, (s.day::timestamp AT TIME ZONE 'UTC')) AS ts_event,
    COALESCE(round(s.credits * public.m365_credit_usd(s.day), 6), 0)::numeric(14, 6) AS cost_usd,
    0::bigint AS tokens,
    NULL::text AS model,
    'unknown'::text AS token_type,
    'confirmed'::text AS identity_state,
    'api-reconciled'::text AS usage_provenance,
    s.activity,
    'provider-day-grain'::text AS model_gap_reason,
    s.project_basis,
    s.credits
  FROM m365_session s
  JOIN m365_person_day pdm ON pdm.teammate_id = s.teammate_id AND pdm.day = s.day
  WHERE public.m365_usage_on()
    AND s.credits > 0
    AND NOT EXISTS (
      SELECT 1 FROM m365_detail_fetch f
       WHERE f.teammate_id = s.teammate_id AND f.day = s.day AND f.overrun
    );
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


CREATE OR REPLACE VIEW v_resolved_usage_current WITH (security_invoker = true) AS
SELECT u.teammate_id,
       CASE WHEN t.id IS NULL THEN u.region_id ELSE t.region_id END AS region_id,
       CASE WHEN t.id IS NULL THEN u.org_unit_id ELSE t.org_unit_id END AS org_unit_id,
       CASE WHEN t.id IS NOT NULL AND u.usage_provenance = 'provider-usage'
            THEN c.cost_owning_unit_id ELSE u.cost_owning_unit_id END AS cost_owning_unit_id,
       u.project_id, u.tool, u.ts_event, u.cost_usd, u.tokens, u.model, u.token_type,
       u.identity_state, u.usage_provenance, u.activity, u.model_gap_reason,
       u.basis, u.assignment_id, u.share_pct, u.share_rank, u.own_project_id,
       u.credits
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
       u.credits
  FROM usage_rollup_daily u
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;


-- ── Partitions ahead: ensure_monthly_partitions keeps the new lane too ─────
-- 0190's function, copied, with one more row in its list.
CREATE OR REPLACE FUNCTION ensure_monthly_partitions(months_ahead int DEFAULT 3)
RETURNS TABLE (table_name text, created int, failed int, default_rows bigint, last_error text)
LANGUAGE plpgsql
SECURITY DEFINER
-- Empty search_path: a SECURITY DEFINER function must not resolve unqualified
-- names through the caller's path (0111). Every name below is qualified.
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  this_month date := date_trunc('month', (now() AT TIME ZONE 'UTC'))::date;
  m date;
  first_day text;
  next_day text;
  part text;
  t record;
  n_created int;
  n_failed int;
  err text;
BEGIN
  IF months_ahead IS NULL OR months_ahead < 1 OR months_ahead > 12 THEN
    RAISE EXCEPTION 'ensure_monthly_partitions: months_ahead must be 1 to 12, got %', months_ahead;
  END IF;

  FOR t IN SELECT * FROM (VALUES
      -- provider_usage_fact is partitioned on a DATE: plain date bounds.
      ('provider_usage_fact', false),
      -- attribution_record on a timestamptz: explicit +00 bounds, so no session
      -- time zone moves them (0055 says why).
      ('attribution_record', true),
      -- 0202: Microsoft's per-person lane, on a DATE.
      ('m365_person_day', false)) AS x(name, tz)
  LOOP
    n_created := 0;
    n_failed := 0;
    err := NULL;
    m := this_month;
    WHILE m <= (this_month + pg_catalog.make_interval(months => months_ahead))::date LOOP
      part := t.name || '_' || pg_catalog.to_char(m, 'YYYY_MM');
      -- ISO text, whatever the caller's DateStyle.
      first_day := pg_catalog.to_char(m, 'YYYY-MM-DD');
      next_day := pg_catalog.to_char((m + interval '1 month')::date, 'YYYY-MM-DD');
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_inherits i
          JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE i.inhparent = pg_catalog.to_regclass('public.' || t.name)
           AND n.nspname = 'public' AND c.relname = part
      ) THEN
        BEGIN
          IF t.tz THEN
            EXECUTE pg_catalog.format(
              'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
              part, t.name, first_day || ' 00:00:00+00', next_day || ' 00:00:00+00');
          ELSE
            EXECUTE pg_catalog.format(
              'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
              part, t.name, first_day, next_day);
          END IF;
          EXECUTE pg_catalog.format(
            'ALTER TABLE public.%I SET (autovacuum_vacuum_insert_scale_factor = 0.05)', part);
          n_created := n_created + 1;
        EXCEPTION WHEN OTHERS THEN
          -- Typically: the DEFAULT partition already holds rows of this month
          -- (move them out, then this succeeds), a same-named table that is not
          -- a partition, or the parent's lock not had in time (retried).
          n_failed := n_failed + 1;
          err := COALESCE(err, part || ': ' || SQLSTATE || ' ' || SQLERRM);
          RAISE WARNING 'ensure_monthly_partitions: % not created: % %', part, SQLSTATE, SQLERRM;
        END;
      END IF;
      m := (m + interval '1 month')::date;
    END LOOP;

    table_name := t.name;
    created := n_created;
    failed := n_failed;
    last_error := err;
    BEGIN
      EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', t.name || '_default')
        INTO default_rows;
    EXCEPTION WHEN OTHERS THEN
      -- Not known (e.g. the lock was not had in time): NULL, never a guess.
      default_rows := NULL;
      last_error := COALESCE(last_error, t.name || '_default: ' || SQLSTATE || ' ' || SQLERRM);
    END;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- ── The usage month floor follows the switch (0133's view, #709) ─────────────
-- The reporting shell's earliest month. A Microsoft rest-of-day row is usage
-- only while the m365-copilot switch is on, so it is left out of the floor
-- while it is off (the shell is then what it was before the feature: gate
-- (b)), and Microsoft's own person-days count while it is on. Each MIN still
-- reads an index from its low end (unaccounted_usage's on the UTC expression,
-- 0126; m365_person_day's on day): the switch is a one-time filter.
CREATE OR REPLACE VIEW v_usage_month_floor
WITH (security_invoker = true) AS
SELECT to_char(
         LEAST(
           (SELECT MIN(ts_event) FROM attribution_record),
           (SELECT MIN(day::timestamp AT TIME ZONE 'UTC') FROM unaccounted_usage
             WHERE tool <> 'm365-copilot' OR public.m365_usage_on()),
           (SELECT MIN(date::timestamp AT TIME ZONE 'UTC') FROM provider_usage_fact),
           (SELECT MIN(date::timestamp AT TIME ZONE 'UTC') FROM actual_spend),
           (SELECT MIN(period_date::timestamp AT TIME ZONE 'UTC') FROM reconciliation_record),
           -- MIN over the plain day, cast after: m365_person_day_day_idx is on day.
           (SELECT MIN(day) FROM m365_person_day
             WHERE public.m365_usage_on() AND credits > 0)::timestamp AT TIME ZONE 'UTC'
         ),
         'YYYY-MM'
       ) AS month_floor;

-- A Business Unit's projects in the rollup (server/reporting/cost-centres.ts, the
-- unit report's project rows): `u.project_id = ANY (the unit's projects)` beside the
-- unit's untagged arm on (cost_owning_unit_id, day). The only project index so far
-- is partial (basis = 'assigned', 0201); with the Microsoft lane in the month the
-- report was planned as a scan of the whole rollup (volume gate, issue 709).
CREATE INDEX usage_rollup_daily_project_day_idx ON usage_rollup_daily (project_id, day);
