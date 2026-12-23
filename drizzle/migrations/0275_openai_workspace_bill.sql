-- 0275: OpenAI's bill (issue 1276 step 2). One row per connection, UTC day and provider user ('' is the workspace, a
-- control total that is never a line), the charging switch, and the OpenAI lines of v_bill_line. Nothing is charged
-- until an Admin turns it on. Safe to run again.

CREATE TABLE IF NOT EXISTS openai_workspace_bill_day (
  connection_id uuid NOT NULL REFERENCES provider_enterprise(id) ON DELETE CASCADE,
  usage_day date NOT NULL,
  provider_user_id text NOT NULL,
  billing_plan text NOT NULL CHECK (billing_plan IN ('enterprise-usd', 'enterprise-credits')),
  total_cost_usd numeric,
  codex_cost_usd numeric,
  other_cost_usd numeric,
  charged boolean NOT NULL DEFAULT false,
  pulled_at timestamptz NOT NULL,
  PRIMARY KEY (connection_id, usage_day, provider_user_id)
);
CREATE INDEX IF NOT EXISTS openai_workspace_bill_day_day_idx ON openai_workspace_bill_day (usage_day);
CREATE INDEX IF NOT EXISTS openai_workspace_bill_day_user_idx ON openai_workspace_bill_day (connection_id, provider_user_id);

COMMENT ON TABLE openai_workspace_bill_day IS
  'OpenAI''s bill: per UTC day, the workspace row (empty provider_user_id) and each user''s. Money is what OpenAI priced, null where it gave none. Only the enterprise-usd plan is a bill amount.';

DROP POLICY IF EXISTS openai_workspace_bill_day_admin ON openai_workspace_bill_day;
CREATE POLICY openai_workspace_bill_day_admin ON openai_workspace_bill_day FOR ALL
  USING (current_setting('app.user_role', true) = 'global-finops');

ALTER TABLE provider_enterprise
  ADD COLUMN IF NOT EXISTS openai_charged datemultirange NOT NULL DEFAULT '{}'::datemultirange,
  ADD COLUMN IF NOT EXISTS openai_bill_due datemultirange NOT NULL DEFAULT '{}'::datemultirange,
  ADD COLUMN IF NOT EXISTS openai_bill_read datemultirange NOT NULL DEFAULT '{}'::datemultirange,
  ADD COLUMN IF NOT EXISTS openai_on_credits datemultirange NOT NULL DEFAULT '{}'::datemultirange,
  ADD COLUMN IF NOT EXISTS openai_bill_reread_at timestamptz;

COMMENT ON COLUMN provider_enterprise.openai_charged IS
  'The UTC days an OpenAI workspace''s bill is charged. Turning charging on or off changes it from the first day of that month, so earlier months keep what they had.';
COMMENT ON COLUMN provider_enterprise.openai_bill_due IS
  'The UTC days an OpenAI workspace was pulled on the dollar plan, so a dollar bill is due for each. A switch of plan or usage source opens or closes it on its own day, which belongs to the new setting.';
COMMENT ON COLUMN provider_enterprise.openai_bill_read IS
  'The finished UTC days whose OpenAI bill was read on the dollar plan, with or without an amount. A day missing here was never read, so what it cost is unknown and not $0.';
COMMENT ON COLUMN provider_enterprise.openai_on_credits IS
  'The UTC days a read showed OpenAI priced in credits and not in dollars, so no dollar bill is due for them, such as the days before a workspace moved to the dollar plan.';
COMMENT ON COLUMN provider_enterprise.openai_bill_reread_at IS
  'When the current and previous month of an OpenAI bill were last all read again.';

-- A workspace already on the dollar plan has no recorded switch: it starts after the last day stored under another plan,
-- or on the day it was added.
UPDATE provider_enterprise e
   SET openai_bill_due = datemultirange(daterange(COALESCE(
         (SELECT MAX(d.usage_day) + 1 FROM openai_workspace_usage_day d
           WHERE d.connection_id = e.id AND d.billing_plan <> 'enterprise-usd'),
         (e.created_at AT TIME ZONE 'UTC')::date), NULL))
 WHERE e.provider = 'openai' AND e.reconciliation_mode = 'reconciled' AND e.openai_billing_plan = 'enterprise-usd'
   AND isempty(e.openai_bill_due);

ALTER TABLE provider_enterprise DROP CONSTRAINT IF EXISTS provider_enterprise_openai_settings_chk;
ALTER TABLE provider_enterprise
  ADD CONSTRAINT provider_enterprise_openai_settings_chk CHECK (
    (provider = 'openai' AND openai_billing_plan IS NOT NULL
      AND openai_billing_plan IN ('unconfirmed', 'enterprise-usd', 'enterprise-credits')
      AND external_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND (billing = 'tracked' OR (billing = 'billed' AND openai_billing_plan = 'enterprise-usd'))
      AND github_app_id IS NULL
      AND flat_seat_price_usd IS NULL
      AND included_allowance_usd IS NULL
      AND overage_allocation_policy = 'consumption-share')
    OR
    (provider <> 'openai' AND openai_billing_plan IS NULL)
  );

-- billed_unit_daily: an OpenAI row is what was read, and says whether it is charged.
ALTER TABLE billed_unit_daily ADD COLUMN IF NOT EXISTS charged boolean NOT NULL DEFAULT true;
ALTER TABLE billed_unit_daily ADD COLUMN IF NOT EXISTS unpriced integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN billed_unit_daily.unpriced IS
  'v_bill_line''s count, summed: above 0 the amount can only rise, below 0 it may still fall, and 0 with complete is exact.';
DROP INDEX IF EXISTS billed_unit_daily_grain_unique;
CREATE UNIQUE INDEX billed_unit_daily_grain_unique ON billed_unit_daily (
  day,
  grain,
  tool,
  cost_class,
  charged,
  COALESCE(region_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(cost_owning_unit_id, '00000000-0000-0000-0000-000000000000'::uuid)
);

-- A month recorded with an amount OpenAI gave no price for keeps the priced part, marked; 0 and not complete is unknown.
ALTER TABLE reporting_snapshot_charge ADD COLUMN IF NOT EXISTS complete boolean NOT NULL DEFAULT true;
ALTER TABLE reporting_snapshot_charge ADD COLUMN IF NOT EXISTS unpriced integer NOT NULL DEFAULT 0;
-- The same for the month's chargeable total. A month recorded before this column had every price.
ALTER TABLE reporting_snapshot ADD COLUMN IF NOT EXISTS chargeable_complete boolean NOT NULL DEFAULT true;

DROP TRIGGER IF EXISTS openai_workspace_bill_day_billed_dirty_ins ON openai_workspace_bill_day;
CREATE TRIGGER openai_workspace_bill_day_billed_dirty_ins
  AFTER INSERT ON openai_workspace_bill_day
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('usage_day', 'TRUE', 'bill');
DROP TRIGGER IF EXISTS openai_workspace_bill_day_billed_dirty_upd ON openai_workspace_bill_day;
CREATE TRIGGER openai_workspace_bill_day_billed_dirty_upd
  AFTER UPDATE ON openai_workspace_bill_day
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('usage_day', 'TRUE', 'bill');
DROP TRIGGER IF EXISTS openai_workspace_bill_day_billed_dirty_del ON openai_workspace_bill_day;
CREATE TRIGGER openai_workspace_bill_day_billed_dirty_del
  AFTER DELETE ON openai_workspace_bill_day
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('usage_day', 'TRUE', 'bill');

-- why(invariant): matching, unmatching or a conflict moves a person's bill between their unit and "not matched".
CREATE OR REPLACE FUNCTION billed_openai_person_mark_dirty() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r openai_workspace_user%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  INSERT INTO billed_unit_dirty (month, scope)
  SELECT DISTINCT date_trunc('month', b.usage_day)::date, 'bill'
    FROM openai_workspace_bill_day b
   WHERE b.connection_id = r.connection_id AND b.provider_user_id = r.provider_user_id
  ON CONFLICT (month, scope) DO UPDATE SET marked_at = statement_timestamp();
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION billed_openai_person_mark_dirty() FROM PUBLIC;

DROP TRIGGER IF EXISTS openai_workspace_user_billed_dirty_insdel ON openai_workspace_user;
CREATE TRIGGER openai_workspace_user_billed_dirty_insdel
  AFTER INSERT OR DELETE ON openai_workspace_user
  FOR EACH ROW EXECUTE FUNCTION billed_openai_person_mark_dirty();
DROP TRIGGER IF EXISTS openai_workspace_user_billed_dirty_upd ON openai_workspace_user;
CREATE TRIGGER openai_workspace_user_billed_dirty_upd
  AFTER UPDATE OF teammate_id, identity_conflict ON openai_workspace_user
  FOR EACH ROW
  WHEN (OLD.teammate_id IS DISTINCT FROM NEW.teammate_id OR OLD.identity_conflict IS DISTINCT FROM NEW.identity_conflict)
  EXECUTE FUNCTION billed_openai_person_mark_dirty();

-- v_bill_line gains OpenAI: a person's part by product ('person'), and the day's bill less the matched people
-- ('unmatched', no person and no Business Unit, signed). The workspace row is only the total they are worked from.
-- A day whose workspace total is known is known as a whole, so a matched person with no total only moves money between
-- their line and the remainder: `unpriced` counts +1 on each such line and the same number below 0 on the remainder, so
-- any sum of lines is exact when it adds to 0, can only rise above 0 and may still fall below 0. `complete` is false where
-- the day's own total is unknown, which nothing cancels.
CREATE OR REPLACE VIEW v_bill_line WITH (security_invoker = true) AS
SELECT CASE WHEN a.tool IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli')
            THEN 'github' ELSE 'anthropic' END AS provider,
       a.tool AS product,
       'person'::text AS held,
       a.teammate_id,
       c.cost_owning_unit_id,
       t.region_id,
       a.date AS period_date,
       'day'::text AS grain,
       a.cost_usd::numeric AS amount_usd,
       (a.input_tokens + a.output_tokens)::numeric AS tokens,
       NULL::numeric AS seats,
       'metered'::text AS cost_class,
       (NOT a.chargeback_exempt AND a.tool NOT IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli')) AS in_billed,
       (NOT a.chargeback_exempt AND a.tool NOT IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli') AND t.id IS NOT NULL) AS in_charged,
       (NOT a.chargeback_exempt AND a.tool NOT IN ('copilot', 'copilot-agent', 'copilot-license', 'copilot-usage', 'copilot-unclassified', 'copilot-cli') AND t.id IS NOT NULL) AS chargeable,
       TRUE AS complete,
       0 AS unpriced
  FROM actual_spend a
  LEFT JOIN teammate t ON t.id = a.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
UNION ALL
SELECT 'github', l.product, 'pool', NULL::uuid, b.cost_owning_unit_id, ou.region_id, b.month, 'month',
       SUM(l.amount_usd), NULL::numeric, SUM(l.seats), l.cost_class,
       TRUE, l.in_charged, l.in_charged AND l.cost_class <> 'unclassified',
       NOT bool_or(b.license_net_usd IS NULL AND COALESCE(b.usage_gross_usd, 0) > 0), 0
  FROM copilot_pool_bill b
  LEFT JOIN (SELECT DISTINCT provider_enterprise_id, month FROM copilot_overage_allocation) al
    ON al.provider_enterprise_id = b.provider_enterprise_id AND al.month = b.month
  CROSS JOIN LATERAL (VALUES
    ('copilot-license'::text, 'seat'::text, COALESCE(b.license_net_usd, 0), b.seats, TRUE),
    ('copilot-usage'::text, 'metered'::text, COALESCE(b.overage_net_usd, 0), NULL::numeric,
      al.month IS NULL),
    ('copilot-unclassified'::text, 'unclassified'::text, COALESCE(b.unclassified_net_usd, 0), NULL::numeric, TRUE)
  ) AS l(product, cost_class, amount_usd, seats, in_charged)
  LEFT JOIN org_unit ou ON ou.id = b.cost_owning_unit_id
 GROUP BY b.cost_owning_unit_id, ou.region_id, b.month, l.product, l.cost_class, l.in_charged
UNION ALL
SELECT 'github', 'copilot-usage', 'pool', NULL::uuid, coa.cost_owning_unit_id, ou.region_id, coa.month, 'month',
       SUM(coa.allocated_usd), NULL::numeric, NULL::numeric, 'metered',
       FALSE, TRUE, TRUE,
       NOT bool_or(u.provider_enterprise_id IS NOT NULL), 0
  FROM copilot_overage_allocation coa
  LEFT JOIN (SELECT DISTINCT provider_enterprise_id, month FROM copilot_pool_bill
              WHERE license_net_usd IS NULL AND COALESCE(usage_gross_usd, 0) > 0) u
    ON u.provider_enterprise_id = coa.provider_enterprise_id AND u.month = coa.month
  LEFT JOIN org_unit ou ON ou.id = coa.cost_owning_unit_id
 GROUP BY coa.cost_owning_unit_id, ou.region_id, coa.month
UNION ALL
SELECT 'openai', l.product, 'person', u.teammate_id, c.cost_owning_unit_id, t.region_id, b.usage_day, 'day',
       l.amount_usd, NULL::numeric, NULL::numeric, 'metered',
       TRUE, b.charged AND t.id IS NOT NULL, b.charged AND t.id IS NOT NULL,
       b.total_cost_usd IS NOT NULL OR w.total_cost_usd IS NOT NULL,
       CASE WHEN b.total_cost_usd IS NULL AND w.total_cost_usd IS NOT NULL THEN 1 ELSE 0 END
  FROM openai_workspace_bill_day b
  LEFT JOIN openai_workspace_bill_day w
    ON w.connection_id = b.connection_id AND w.usage_day = b.usage_day AND w.provider_user_id = ''
   AND w.billing_plan = 'enterprise-usd'
  JOIN openai_workspace_user u
    ON u.connection_id = b.connection_id AND u.provider_user_id = b.provider_user_id
   AND u.teammate_id IS NOT NULL AND NOT u.identity_conflict
  CROSS JOIN LATERAL (VALUES
    ('codex'::text, b.codex_cost_usd, b.codex_cost_usd IS NOT NULL),
    ('openai-other'::text, b.other_cost_usd, b.other_cost_usd IS NOT NULL),
    ('openai-unsplit'::text,
      COALESCE(b.total_cost_usd, CASE WHEN COALESCE(b.codex_cost_usd, b.other_cost_usd) IS NOT NULL
                                      THEN COALESCE(b.codex_cost_usd, 0) + COALESCE(b.other_cost_usd, 0) END)
        - COALESCE(b.codex_cost_usd, 0) - COALESCE(b.other_cost_usd, 0),
      (b.codex_cost_usd IS NULL AND b.other_cost_usd IS NULL)
        OR COALESCE(b.total_cost_usd - COALESCE(b.codex_cost_usd, 0) - COALESCE(b.other_cost_usd, 0), 0) <> 0)
  ) AS l(product, amount_usd, present)
  LEFT JOIN teammate t ON t.id = u.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
 WHERE b.billing_plan = 'enterprise-usd' AND b.provider_user_id <> '' AND l.present
UNION ALL
SELECT 'openai', 'openai-unmatched', 'unmatched', NULL::uuid, NULL::uuid, NULL::uuid, d.usage_day, 'day',
       d.amount_usd, NULL::numeric, NULL::numeric, 'metered',
       TRUE, d.charged, d.charged, d.complete, d.unpriced
  FROM (
    SELECT p.connection_id, p.usage_day,
           CASE WHEN MAX(p.total_cost_usd) FILTER (WHERE p.provider_user_id = '') IS NOT NULL
                THEN MAX(p.total_cost_usd) FILTER (WHERE p.provider_user_id = '') - COALESCE(SUM(p.part) FILTER (WHERE p.matched), 0)
                ELSE SUM(p.part) FILTER (WHERE p.provider_user_id <> '' AND NOT p.matched) END AS amount_usd,
           MAX(p.total_cost_usd) FILTER (WHERE p.provider_user_id = '') IS NOT NULL AS complete,
           CASE WHEN MAX(p.total_cost_usd) FILTER (WHERE p.provider_user_id = '') IS NOT NULL
                THEN -COALESCE(SUM(p.lines) FILTER (WHERE p.matched AND p.total_cost_usd IS NULL), 0) ELSE 0 END::int AS unpriced,
           bool_or(p.charged) AS charged
      FROM (
        SELECT b.connection_id, b.usage_day, b.provider_user_id, b.total_cost_usd, b.charged,
               COALESCE(b.total_cost_usd, CASE WHEN COALESCE(b.codex_cost_usd, b.other_cost_usd) IS NOT NULL
                                               THEN COALESCE(b.codex_cost_usd, 0) + COALESCE(b.other_cost_usd, 0) END) AS part,
               -- The person's lines above when they have no total: one per priced part, or the one that says there is none.
               GREATEST(num_nonnulls(b.codex_cost_usd, b.other_cost_usd), 1) AS lines,
               (u.teammate_id IS NOT NULL AND NOT u.identity_conflict) IS TRUE AS matched
          FROM openai_workspace_bill_day b
          LEFT JOIN openai_workspace_user u
            ON u.connection_id = b.connection_id AND u.provider_user_id = b.provider_user_id
         WHERE b.billing_plan = 'enterprise-usd'
      ) p
     GROUP BY p.connection_id, p.usage_day
  ) d
 WHERE d.amount_usd IS DISTINCT FROM 0 OR NOT d.complete OR d.unpriced <> 0;

COMMENT ON VIEW v_bill_line IS
  'Bill lines by provider, product, person, pool or unmatched remainder, and period: the only bill view the application reads, through server/usage/spend (spendBilled). Never add it to a usage view.';
