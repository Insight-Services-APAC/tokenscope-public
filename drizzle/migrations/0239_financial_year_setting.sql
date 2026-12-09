-- 0239: financial_year_setting: the admin "Financial year starts in" month.
--
-- Quarters and year to date on every screen follow this month. The day stays UTC.
--
-- SINGLE LOGICAL ROW, same shape as 0217: `key` is pinned to 'policy'. NO SEED ROW: an absent row means
-- the install's own default applies (env NUXT_FY_START_MONTH, else 1 = January), so an installer can
-- set the default without touching the database. Safe to run again (the tests re-run migrations).
CREATE TABLE IF NOT EXISTS financial_year_setting (
  key         TEXT PRIMARY KEY DEFAULT 'policy' CHECK (key = 'policy'),
  start_month SMALLINT NOT NULL CHECK (start_month BETWEEN 1 AND 12),
  updated_by  UUID REFERENCES teammate(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RLS is NOT enabled here, for the reason given in 0217: the boot gate refuses an install already
-- connecting as the app role when a table has RLS enabled and not forced. The live gate on the write
-- is requireRole('platform-admin') on the PUT.
REVOKE ALL ON financial_year_setting FROM PUBLIC;

DROP POLICY IF EXISTS financial_year_setting_read ON financial_year_setting;
CREATE POLICY financial_year_setting_read ON financial_year_setting
  FOR SELECT
  USING (true);

DROP POLICY IF EXISTS financial_year_setting_write ON financial_year_setting;
CREATE POLICY financial_year_setting_write ON financial_year_setting
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE financial_year_setting IS
  'Admin month the financial year starts in. Single row; ABSENT ROW = the install default (NUXT_FY_START_MONTH, else 1).';
