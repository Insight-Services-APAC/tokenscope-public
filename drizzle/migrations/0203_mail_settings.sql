-- Alert-email settings kept in the database (issue 737; spec docs/design/ideas/admin-secrets).
--
-- ONE row (id is always true). If the row exists it is the whole mail configuration; with no row
-- the deployment's NUXT_MAIL_* settings apply (server/alerts/mail/settings.ts). No secret lives
-- here: the relay password and the stop-link key are Key Vault secrets.
--
-- WHO TOUCHES WHAT
--   read   every request lane (the pages only ask "can mail be sent?") and the worker lane;
--   write  platform admins only, through PUT /api/v1/admin/mail (the request role word for a
--          platform admin is 'global-finops', the same word the worker lane carries).

CREATE TABLE mail_settings (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- 'off' is a saved choice: mail is off whatever the deployment's settings say.
  route           text NOT NULL CHECK (route IN ('off', 'smtp', 'acs')),
  acs_endpoint    text NOT NULL DEFAULT '',
  smtp_host       text NOT NULL DEFAULT '',
  smtp_port       int  NOT NULL DEFAULT 587 CHECK (smtp_port IN (587, 465)),
  smtp_username   text NOT NULL DEFAULT '',
  from_address    text NOT NULL DEFAULT '',
  from_name       text NOT NULL DEFAULT '',
  -- Most emails sent in a UTC day, deployment wide (relays have sending limits); NULL = no limit.
  daily_limit     int  CHECK (daily_limit IS NULL OR daily_limit BETWEEN 1 AND 100000),
  summary_hour_utc int NOT NULL DEFAULT 21 CHECK (summary_hour_utc BETWEEN 0 AND 23),
  weekly_day      int  NOT NULL DEFAULT 0 CHECK (weekly_day BETWEEN 0 AND 6),
  updated_by      uuid REFERENCES teammate(id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mail_settings ENABLE ROW LEVEL SECURITY;
-- Not sensitive (no secret, no address of a person): readable by any session, as governance_setting.
CREATE POLICY mail_settings_read ON mail_settings FOR SELECT USING (true);
CREATE POLICY mail_settings_write ON mail_settings FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'))
  WITH CHECK (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

-- A failed hand-over waits before its next try. That wait is NOT a lease: a row waiting to retry
-- is not in flight, so it must not count against the daily limit (issue 737 review). The sender
-- claims only rows whose retry_after is null or past.
ALTER TABLE alert_mail_outbox ADD COLUMN retry_after timestamptz;
