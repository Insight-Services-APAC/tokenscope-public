-- 0208: billed money per Business Unit per day (issue 683 item 15 and 17; issue 699;
-- rule P8 of docs/design/ideas/m365-copilot-credits/performance.md).
--
-- The billed twin of usage_unit_daily (0186). Same job (estate questions read a
-- table with no person column), the other unit of account: what the providers
-- BILLED, homed to the Business Unit that owns the cost. It is derived from the
-- bill side only (actual_spend through v_finance_bill_chargeback, copilot_pool_bill
-- through v_finance_copilot_pool_chargeback), never from OTel or the usage lane,
-- and it is never added to usage_unit_daily (a test walks the readers).
--
-- GRAIN: (day UTC, grain, tool, cost_class, region, Business Unit). A NULL unit
-- is that tool's unallocated line.
--   grain 'day'   Anthropic (daily at source) and the Microsoft per-unit
--                 indicative rows: the day the bill covers.
--   grain 'month' GitHub Copilot and the Microsoft company line. These are
--                 monthly at source (copilot_pool_bill has one row per org and
--                 month, the current month to date), so the row sits on the
--                 month's first day and is never spread over days: a spread
--                 would invent a daily shape the bill does not have. The
--                 forecast reads a month row as "billed so far this month" and
--                 takes a daily shape from the usage lane, as spec item 15 does
--                 for Microsoft.
--
-- cost_class:
--   metered       what is used and billed (Anthropic, Copilot AI credits)
--   seat          Copilot licence charges (seats, kept apart from metered)
--   unclassified  Copilot bill lines no classifier took: counted, never charged
--   indicative    Microsoft 365 Copilot per unit: people's billable credits at
--                 the set price. NEVER part of a chargeable total
--   company-line  Microsoft's funding line for the month (unit NULL). Never
--                 chargeable; the signed reconciliation of D6 is this minus the
--                 unit rows
--
-- KEPT CURRENT by the usage-rollup worker's run (server/billed/billed-unit-writer.ts):
-- statement triggers mark the month of every change to actual_spend,
-- copilot_pool_bill, copilot_overage_allocation, m365_funding_month and the Microsoft rows of usage_unit_daily
-- in billed_unit_dirty; a person who changes region or Business Unit marks the
-- months of their bill; the worker rebuilds each dirty month in one transaction.
-- A provider that corrects a closed month dirties that month, so closed months
-- are never frozen against the authoritative source.

CREATE TABLE billed_unit_daily (
  day date NOT NULL,
  grain text NOT NULL,
  tool text NOT NULL,
  cost_class text NOT NULL,
  region_id uuid,
  cost_owning_unit_id uuid,
  amount_usd numeric(14, 6) NOT NULL,
  credits numeric(20, 4) NOT NULL DEFAULT 0,
  seats integer,
  complete boolean NOT NULL DEFAULT true,
  CONSTRAINT billed_unit_daily_grain_chk CHECK (grain IN ('day', 'month')),
  CONSTRAINT billed_unit_daily_class_chk
    CHECK (cost_class IN ('metered', 'seat', 'unclassified', 'indicative', 'company-line')),
  CONSTRAINT billed_unit_daily_month_first_chk
    CHECK (grain = 'day' OR extract(day FROM day) = 1)
);

CREATE UNIQUE INDEX billed_unit_daily_grain_unique ON billed_unit_daily (
  day,
  grain,
  tool,
  cost_class,
  COALESCE(region_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(cost_owning_unit_id, '00000000-0000-0000-0000-000000000000'::uuid)
);
CREATE INDEX billed_unit_daily_cou_day_idx ON billed_unit_daily (cost_owning_unit_id, day);
CREATE INDEX billed_unit_daily_region_day_idx ON billed_unit_daily (region_id, day);

ALTER TABLE billed_unit_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billed_unit_daily FROM PUBLIC;
CREATE POLICY billed_unit_daily_admin_only ON billed_unit_daily
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE billed_unit_daily IS
  'Billed money per (day UTC, grain, tool, cost class, region, Business Unit), from the bill tables only. NULL unit = that tool''s unallocated line. Monthly sources land as one month row on the 1st. Indicative and company-line rows are Microsoft and never chargeable. Never added to usage_unit_daily (performance.md P8; issue 683, 699).';

-- Months whose billed rows are out of date, per scope: 'bill' = Anthropic and
-- GitHub rows, 'microsoft' = the indicative and company-line rows.
CREATE TABLE billed_unit_dirty (
  month date NOT NULL,
  scope text NOT NULL,
  marked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (month, scope),
  CONSTRAINT billed_unit_dirty_first_chk CHECK (extract(day FROM month) = 1),
  CONSTRAINT billed_unit_dirty_scope_chk CHECK (scope IN ('bill', 'microsoft'))
);
ALTER TABLE billed_unit_dirty ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billed_unit_dirty FROM PUBLIC;
CREATE POLICY billed_unit_dirty_admin_only ON billed_unit_dirty
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

-- The region and Business Unit each person's bill was last homed under, so a
-- move can dirty the months of their bill.
CREATE TABLE billed_unit_placement (
  teammate_id uuid PRIMARY KEY REFERENCES teammate(id) ON DELETE CASCADE,
  region_id uuid,
  cost_owning_unit_id uuid
);
ALTER TABLE billed_unit_placement ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billed_unit_placement FROM PUBLIC;
CREATE POLICY billed_unit_placement_admin_only ON billed_unit_placement
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

-- Which days a provider's pull covered (ruling e: a day is settled for the
-- forecast when it is at least 2 days old and its pull succeeded).
CREATE TABLE billed_day_coverage (
  provider text NOT NULL,
  day date NOT NULL,
  covered_at timestamptz NOT NULL,
  PRIMARY KEY (provider, day),
  CONSTRAINT billed_day_coverage_provider_chk CHECK (provider IN ('anthropic', 'github'))
);
ALTER TABLE billed_day_coverage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billed_day_coverage FROM PUBLIC;
CREATE POLICY billed_day_coverage_admin_only ON billed_day_coverage
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE billed_day_coverage IS
  'A day a provider pull covered, recorded when a pull that reached it succeeded after the day ended. Absent = not complete. Written with billed_unit_daily by the usage-rollup run (issue 683).';

-- SECURITY DEFINER: the bill writers run under whatever role the worker holds
-- and must never fail because they cannot mark a month.
CREATE FUNCTION billed_unit_mark_dirty() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  col text := TG_ARGV[0];
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    EXECUTE format(
      'INSERT INTO billed_unit_dirty (month, scope) SELECT DISTINCT date_trunc(''month'', %1$I)::date, %3$L FROM new_rows WHERE %2$s ON CONFLICT (month, scope) DO UPDATE SET marked_at = statement_timestamp()',
      col, TG_ARGV[1], TG_ARGV[2]);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    EXECUTE format(
      'INSERT INTO billed_unit_dirty (month, scope) SELECT DISTINCT date_trunc(''month'', %1$I)::date, %3$L FROM old_rows WHERE %2$s ON CONFLICT (month, scope) DO UPDATE SET marked_at = statement_timestamp()',
      col, TG_ARGV[1], TG_ARGV[2]);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION billed_unit_mark_dirty() FROM PUBLIC;

CREATE TRIGGER actual_spend_billed_dirty_ins
  AFTER INSERT ON actual_spend
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('date', 'TRUE', 'bill');
CREATE TRIGGER actual_spend_billed_dirty_upd
  AFTER UPDATE ON actual_spend
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('date', 'TRUE', 'bill');
CREATE TRIGGER actual_spend_billed_dirty_del
  AFTER DELETE ON actual_spend
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('date', 'TRUE', 'bill');

CREATE TRIGGER copilot_pool_bill_billed_dirty_ins
  AFTER INSERT ON copilot_pool_bill
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'bill');
CREATE TRIGGER copilot_pool_bill_billed_dirty_upd
  AFTER UPDATE ON copilot_pool_bill
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'bill');
CREATE TRIGGER copilot_pool_bill_billed_dirty_del
  AFTER DELETE ON copilot_pool_bill
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'bill');

-- The Copilot overage allocation policy moves overage between units without touching
-- copilot_pool_bill (v_finance_copilot_pool_chargeback reads the allocation rows), so a
-- recompute must dirty the month too or the units keep the old distribution.
CREATE TRIGGER copilot_overage_allocation_billed_dirty_ins
  AFTER INSERT ON copilot_overage_allocation
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'bill');
CREATE TRIGGER copilot_overage_allocation_billed_dirty_upd
  AFTER UPDATE ON copilot_overage_allocation
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'bill');
CREATE TRIGGER copilot_overage_allocation_billed_dirty_del
  AFTER DELETE ON copilot_overage_allocation
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'bill');

CREATE TRIGGER m365_funding_month_billed_dirty_ins
  AFTER INSERT ON m365_funding_month
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'microsoft');
CREATE TRIGGER m365_funding_month_billed_dirty_upd
  AFTER UPDATE ON m365_funding_month
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'microsoft');
CREATE TRIGGER m365_funding_month_billed_dirty_del
  AFTER DELETE ON m365_funding_month
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('month', 'TRUE', 'microsoft');

CREATE TRIGGER usage_unit_daily_billed_dirty_ins
  AFTER INSERT ON usage_unit_daily
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('day', 'tool = ''m365-copilot''', 'microsoft');
CREATE TRIGGER usage_unit_daily_billed_dirty_upd
  AFTER UPDATE ON usage_unit_daily
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('day', 'tool = ''m365-copilot''', 'microsoft');
CREATE TRIGGER usage_unit_daily_billed_dirty_del
  AFTER DELETE ON usage_unit_daily
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION billed_unit_mark_dirty('day', 'tool = ''m365-copilot''', 'microsoft');

-- Built once: every month that has bill rows is dirty, so the first run of the
-- worker fills the table; and the placement each person's bill is homed under.
INSERT INTO billed_unit_dirty (month, scope)
SELECT DISTINCT date_trunc('month', date)::date, 'bill' FROM actual_spend
UNION
SELECT DISTINCT date_trunc('month', month)::date, 'bill' FROM copilot_pool_bill
UNION
SELECT DISTINCT month, 'microsoft' FROM m365_funding_month
UNION
SELECT DISTINCT date_trunc('month', day)::date, 'microsoft' FROM usage_unit_daily WHERE tool = 'm365-copilot'
ON CONFLICT (month, scope) DO NOTHING;

INSERT INTO billed_unit_placement (teammate_id, region_id, cost_owning_unit_id)
SELECT t.id, t.region_id, c.cost_owning_unit_id
  FROM teammate t
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;
