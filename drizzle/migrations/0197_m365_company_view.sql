-- 0197 — Microsoft 365 Copilot: the company view and seats (issues 684 and 708;
-- docs/design/ideas/m365-copilot-credits/spec.md sprint 1, and section C1 of
-- docs/design/ideas/agent365-vision/spec.md).
--
-- BEHIND THE m365-copilot PREVIEW SWITCH. Every table here is read only by routes
-- and workers of that feature, which answer 404 or do not run while it is off.
-- No existing view, rollup or report reads them, so nothing a user sees today
-- changes whether these tables are empty or full (the off-equality gate,
-- tests/integration/preview/preview-switches.test.ts, proves it). Additive only.
--
-- CREDITS ARE THE STORED FACT. Microsoft returns credits, never money. Dollars
-- are derived when read, from m365_price (an admin's price per credit or per
-- seat, by calendar month), and are always shown as estimated. Nothing here is
-- written to actual_spend, provider_usage_fact or any rollup.
--
-- A MISSING DAY IS NEVER ZERO (spec D3). A day Microsoft answered 404 or 503 for
-- has a m365_service_day row in state 'missing' and no usage rows.
--
-- Its own tenant table, not a provider_org row: provider_org is read by dozens
-- of existing paths, and each would need the switch filter. Here nothing old can
-- see it.

-- The connected tenant. One row at most is connected (disconnected_at IS NULL);
-- Disconnect sets disconnected_at and keeps the stored figures, so reconnecting
-- brings them back. Credentials: the app's existing Graph registration (the
-- directory read's), never a secret in the database.
CREATE TABLE m365_tenant (
  tenant_id text PRIMARY KEY,
  display_name text,
  connected_by uuid REFERENCES teammate(id) ON DELETE SET NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  disconnected_at timestamptz,
  -- A backfill an admin asked for, as UTC days [from, to]. The pull takes at
  -- most 92 days of it per run.
  backfill_from date,
  backfill_to date,
  backfill_requested_at timestamptz,
  CONSTRAINT m365_tenant_backfill_chk CHECK (
    (backfill_from IS NULL AND backfill_to IS NULL) OR (backfill_from IS NOT NULL AND backfill_to IS NOT NULL AND backfill_from <= backfill_to)
  )
);
CREATE UNIQUE INDEX m365_tenant_one_connected_idx ON m365_tenant ((true)) WHERE disconnected_at IS NULL;

-- One row per read: whether its permission is granted, when it last worked, and
-- whether Microsoft's answer stopped matching the shape we read (a schema check
-- failure stores nothing from that read, and the last good figures are stale).
CREATE TABLE m365_read_status (
  read text PRIMARY KEY,
  permission text NOT NULL DEFAULT 'unknown',
  checked_at timestamptz,
  last_good_at timestamptz,
  schema_failed_at timestamptz,
  schema_detail text,
  last_error text,
  -- When a 429 asked us to wait: the next run does not call before this.
  retry_after timestamptz,
  CONSTRAINT m365_read_status_read_chk CHECK (read IN ('service', 'funding', 'balance', 'seat_report')),
  CONSTRAINT m365_read_status_permission_chk CHECK (permission IN ('unknown', 'granted', 'missing', 'error'))
);

-- One row per UTC day the service read has been asked about.
--   provisional  answered, but not settled (2 UTC days after it ends) or the
--                last two pulls did not agree
--   complete     settled, and two consecutive pulls agreed
--   missing      Microsoft answered 404 or 503; retried for 14 days
--   unavailable  still missing 14 days after the first try: "unavailable from Microsoft"
CREATE TABLE m365_service_day (
  day date PRIMARY KEY,
  state text NOT NULL,
  pulled_at timestamptz NOT NULL DEFAULT now(),
  -- A hash of the de-duplicated rows of the last answer, and how many
  -- consecutive answers carried that same hash.
  pull_hash text,
  agree_count integer NOT NULL DEFAULT 0,
  first_missing_at timestamptz,
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- Rows the last answer repeated (paging is not a snapshot).
  dup_rows_dropped integer NOT NULL DEFAULT 0,
  CONSTRAINT m365_service_day_state_chk CHECK (state IN ('provisional', 'complete', 'missing', 'unavailable'))
);

-- Credits per Microsoft service per UTC day. service_id is Microsoft's own
-- name, kept raw: a service we do not know yet is stored and shown, never dropped.
CREATE TABLE m365_service_usage (
  day date NOT NULL REFERENCES m365_service_day(day) ON DELETE CASCADE,
  service_id text NOT NULL,
  credits numeric(20, 4) NOT NULL,
  PRIMARY KEY (day, service_id)
);

-- Credits per funding class per calendar month (the funding report's grain).
-- funding_class is raw: only 'prepaid' and 'overage' are charged on the company
-- line; anything else is counted and never charged.
CREATE TABLE m365_funding_month (
  month date NOT NULL,
  funding_class text NOT NULL,
  credits numeric(20, 4) NOT NULL,
  pulled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, funding_class),
  CONSTRAINT m365_funding_month_first_chk CHECK (extract(day FROM month) = 1)
);

-- The tenant's credit balance, one snapshot per UTC day per billing method,
-- taken on the first pull at or after 00:00 UTC.
CREATE TABLE m365_balance_snapshot (
  snapshot_day date NOT NULL,
  billing_method text NOT NULL,
  purchased numeric(20, 4),
  consumed numeric(20, 4),
  remaining numeric(20, 4),
  taken_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (snapshot_day, billing_method)
);

-- Prices an admin set: per credit (kind 'credit', optionally per funding class)
-- or per seat per month (kind 'seat'), effective from the first of a calendar
-- month until a later month's price. A change retires the old row (kept for the
-- audit and "repriced on <date>"); no price, no dollars.
CREATE TABLE m365_price (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  effective_month date NOT NULL,
  funding_class text,
  usd_per_unit numeric(14, 8) NOT NULL,
  set_by uuid REFERENCES teammate(id) ON DELETE SET NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  CONSTRAINT m365_price_kind_chk CHECK (kind IN ('credit', 'seat')),
  CONSTRAINT m365_price_month_chk CHECK (extract(day FROM effective_month) = 1),
  CONSTRAINT m365_price_positive_chk CHECK (usd_per_unit > 0),
  CONSTRAINT m365_price_seat_class_chk CHECK (kind = 'credit' OR funding_class IS NULL)
);
CREATE UNIQUE INDEX m365_price_live_idx ON m365_price (kind, effective_month, coalesce(funding_class, '')) WHERE retired_at IS NULL;

-- 708: who holds a Copilot seat comes from the directory roster (the licence
-- SKUs of each person, read with the permission the roster already uses); when
-- a seat was last used comes from Microsoft's usage report. The report is NOT a
-- roster: it keeps people licensed at any time in 180 days, so it is read only
-- for last use, and rows for people no longer holding a seat are ignored.
ALTER TABLE directory_roster ADD COLUMN assigned_sku_ids text[];
-- The read in progress (0196) copies the roster's columns, so it carries them too.
ALTER TABLE directory_roster_pending ADD COLUMN assigned_sku_ids text[];
-- A read in progress was started without asking for licences, and its next-page
-- link keeps that request: finishing it would store a roster with no seats. Drop
-- it, so the next run starts a read that asks for them.
DELETE FROM directory_roster_pending;
UPDATE directory_roster_read SET pending_next_link = NULL, pending_started_at = NULL,
       pending_pages = 0, pending_users = 0, pending_ms = 0;

-- The usage report's rows, replaced as a whole by each good read. upn is the
-- report's own value: when the tenant hides names it is an opaque string that
-- matches nobody.
CREATE TABLE m365_seat_activity (
  upn text PRIMARY KEY,
  last_activity_date date,
  app_last jsonb NOT NULL DEFAULT '{}'::jsonb,
  report_refresh_date date
);

-- One row: the read that filled m365_seat_activity.
CREATE TABLE m365_seat_read (
  singleton boolean PRIMARY KEY DEFAULT true,
  read_at timestamptz NOT NULL,
  report_refresh_date date,
  rows integer NOT NULL DEFAULT 0,
  -- The report has rows and none of them match a roster person: the tenant hides names.
  names_hidden boolean NOT NULL DEFAULT false,
  -- People the report shows active in the 28 days before its refresh date.
  active_28d integer NOT NULL DEFAULT 0,
  -- The directory read the seat counts (m365_seat_unit) come from: the roster's read_at when
  -- every roster row carried licences and that read was young enough. NULL = no such read yet,
  -- so there are no seat counts (never zero). A seats read without one keeps the last counts.
  licences_read_at timestamptz,
  CONSTRAINT m365_seat_read_singleton_chk CHECK (singleton)
);

-- Seats per Business Unit, written by the seats worker from the roster and the
-- report, so a Business Unit page reads counts and never a person row (P10).
-- org_unit_id NULL: seat holders who are not TokenScope people yet (no unit),
-- counted for the company only. idle is NULL when the tenant hides names (the
-- per-unit split cannot be made; the company estimate is on m365_seat_read).
CREATE TABLE m365_seat_unit (
  org_unit_id uuid REFERENCES org_unit(id) ON DELETE CASCADE,
  region_id uuid REFERENCES region(id) ON DELETE CASCADE,
  seats integer NOT NULL,
  idle integer,
  computed_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX m365_seat_unit_key_idx ON m365_seat_unit (coalesce(org_unit_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- RLS (not the boundary today: routes check roles and scope regions in SQL).
-- Company and unit figures carry no person and may be read by any signed-in
-- role; the tenant's per-person last use (m365_seat_activity) is admin-only.
-- Writes: platform-admin and the worker lane (global-finops, see 0140).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['m365_tenant', 'm365_read_status', 'm365_service_day', 'm365_service_usage', 'm365_funding_month',
                           'm365_balance_snapshot', 'm365_price', 'm365_seat_activity', 'm365_seat_read', 'm365_seat_unit']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))$p$, t || '_admin', t);
    IF t <> 'm365_seat_activity' THEN
      EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT USING (coalesce(current_setting('app.user_role', true), '') <> '')$p$, t || '_read', t);
    END IF;
  END LOOP;
END $$;
