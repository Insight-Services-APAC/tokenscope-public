-- 0267: Microsoft 365 Copilot seats per unit and UTC day (docs/design/ideas/finops-advisory/SPEC.md F4).
--
-- Microsoft keeps no history of licensed users, so the seats worker writes one from the day this
-- table exists: the m365_seat_unit rows of the day, in the same transaction as that snapshot.
--
-- NO FOREIGN KEYS, on purpose: m365_seat_unit goes with its unit or region (ON DELETE CASCADE); a
-- day already recorded stays, so the total of a past day never changes.
-- A DAY WITH NO ROWS IS A GAP, NEVER ZERO: nothing is written without a usable directory read. A
-- usable read that finds no seat at all writes one row with no unit and seats 0.
-- idle is NULL when the tenant hides names or Microsoft's usage report had no rows; with no seats it
-- is 0, because no seat can be idle. Active (seats less idle) and dollars are derived when
-- read. The unit is the one held that day, and business_unit_id the Business Unit it belonged to that day: a team
-- that later moves or is deleted could not say. No person is recorded.
CREATE TABLE m365_seat_unit_day (
  day date NOT NULL,
  tenant_id text NOT NULL,
  -- NULL: seat holders with no unit (not TokenScope people yet), or the zero row above.
  org_unit_id uuid,
  -- NULL: no unit, or a unit outside every Business Unit that day.
  business_unit_id uuid,
  region_id uuid,
  seats integer NOT NULL,
  idle integer,
  -- NULL when Microsoft's usage report had no rows.
  report_refresh_date date,
  computed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT m365_seat_unit_day_seats_chk CHECK (seats >= 0),
  CONSTRAINT m365_seat_unit_day_idle_chk CHECK (idle IS NULL OR idle BETWEEN 0 AND seats)
);
CREATE UNIQUE INDEX m365_seat_unit_day_key_idx
  ON m365_seat_unit_day (tenant_id, day, coalesce(org_unit_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- The policies of m365_seat_unit (0197). Row-level security is not enabled here: the RLS rollout does
-- that (tests/unit/db/migration-rls-enable.test.ts). Routes scope regions in SQL.
REVOKE ALL ON m365_seat_unit_day FROM PUBLIC;
CREATE POLICY m365_seat_unit_day_admin ON m365_seat_unit_day FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
CREATE POLICY m365_seat_unit_day_read ON m365_seat_unit_day FOR SELECT
  USING (coalesce(current_setting('app.user_role', true), '') <> '');

-- Until now an empty usage report counted every seat as idle. Take those counts back at the upgrade,
-- not at the next good read: with no report day nobody measured use, so idle is unknown.
UPDATE m365_seat_unit SET idle = NULL
 WHERE idle IS NOT NULL AND EXISTS (SELECT 1 FROM m365_seat_read WHERE report_refresh_date IS NULL);

COMMENT ON TABLE m365_seat_unit_day IS
  'Microsoft 365 Copilot seats and idle seats per tenant, UTC day and unit, copied from m365_seat_unit by the seats worker. No foreign keys: a removed unit keeps its history. A day with no rows was not read; a day read with no seats has one row with no unit and seats 0.';
