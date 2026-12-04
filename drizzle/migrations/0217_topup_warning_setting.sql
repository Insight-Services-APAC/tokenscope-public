-- 0217: topup_warning_setting: the admin "Warn when a top-up is more than" amount (issue 865).
--
-- A top-up above this amount is still allowed. The person sees a red warning first and the choice is
-- written to the audit log. The hard maximum (1,000,000 USD) stays in code as a runaway guard.
--
-- SINGLE LOGICAL ROW, same shape as 0178: `key` is pinned to 'policy'. NO SEED ROW: an absent row means
-- the install's own default applies (env NUXT_TOPUP_WARN_USD, else 50000), so an installer can set
-- the default without touching the database. The table must exist: the reader queries it on every read.
CREATE TABLE topup_warning_setting (
  key        TEXT PRIMARY KEY DEFAULT 'policy' CHECK (key = 'policy'),
  warn_usd   NUMERIC(14, 2) NOT NULL CHECK (warn_usd > 0 AND warn_usd <= 1000000),
  updated_by UUID REFERENCES teammate(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The policies mirror 0178 (any authenticated user reads, platform-admin writes), but RLS is NOT
-- enabled here. A table with RLS enabled and not forced makes the boot gate
-- (drizzle/assert-runtime-rls-safe.ts) refuse to start an install already connecting as the app role,
-- and the cutover sweep does not revisit an already-swept database. The RLS rollout enables it with
-- the other tables. The live gate on the write is requireRole('platform-admin') on the PUT.
REVOKE ALL ON topup_warning_setting FROM PUBLIC;

CREATE POLICY topup_warning_setting_read ON topup_warning_setting
  FOR SELECT
  USING (true);

CREATE POLICY topup_warning_setting_write ON topup_warning_setting
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE topup_warning_setting IS
  'Admin amount above which a top-up shows a red warning (issue 865). Single row; ABSENT ROW = the install default (NUXT_TOPUP_WARN_USD, else 50000).';
