-- 0215: provider lane retention (issue 699, performance.md P12).
--
-- Three additions for the archive-provider-lane worker. None is read by a report.
--
--   provider_lane_month_check   the worker's latest verdict per month past the window: ready, or the
--                               refusal (which reader, which Business Unit and day, how much). The
--                               admin Workers page shows it. Written whether or not the archiver is on.
--   provider_usage_retired_month  one row per month retired, with the readers that were proven equal
--                               from their floor path before the month's provider_usage_fact rows went.
--   provider_usage_late_arrival provider data that arrived for a day below the archive floor. It is
--                               never applied (nothing writes below the floor); this is the log an
--                               admin sees as "arrived after archive".
--
-- What retiring a month removes: that month's provider_usage_fact rows (person, model and token
-- detail of the provider lane). What it keeps: usage_rollup_daily, usage_unit_daily,
-- billed_unit_daily, the bill tables, actual_spend with its raw_payload, and every audit and seat
-- record. The worker does not touch any person's name, email or identifiers (the P12 person-field
-- clean-up is issue 850).

CREATE TABLE provider_lane_month_check (
  month      date PRIMARY KEY,
  checked_at timestamptz NOT NULL DEFAULT now(),
  ready      boolean NOT NULL,
  reason     text,
  reader     text,
  unit       text,
  day        date,
  amount     numeric(20, 6),
  CONSTRAINT provider_lane_month_check_first_chk CHECK (extract(day FROM month) = 1)
);

CREATE TABLE provider_usage_retired_month (
  month           date PRIMARY KEY,
  retired_at      timestamptz NOT NULL DEFAULT now(),
  lane_rows       bigint NOT NULL,
  lane_cost_usd   numeric(20, 6) NOT NULL,
  readers_checked text[] NOT NULL,
  CONSTRAINT provider_usage_retired_month_first_chk CHECK (extract(day FROM month) = 1)
);

CREATE TABLE provider_usage_late_arrival (
  source        text NOT NULL,
  date          date NOT NULL,
  provider      text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  passes        integer NOT NULL DEFAULT 1,
  PRIMARY KEY (source, date)
);

REVOKE ALL ON TABLE provider_lane_month_check FROM PUBLIC;
REVOKE ALL ON TABLE provider_usage_retired_month FROM PUBLIC;
REVOKE ALL ON TABLE provider_usage_late_arrival FROM PUBLIC;

COMMENT ON TABLE provider_lane_month_check IS
  'Latest verdict of archive-provider-lane per month past the retention window (issue 699): ready, or the refusal with the reader, Business Unit, day and amount that differed. Shown on the admin Workers page; written even while the archiver is off.';

COMMENT ON TABLE provider_usage_retired_month IS
  'Months of provider_usage_fact the archive-provider-lane worker retired (issue 699), with the lane row count and cost at the time and the readers proven equal from their floor path first. Evidence only: no report reads it.';

COMMENT ON TABLE provider_usage_late_arrival IS
  'Provider data that arrived for a day below the provider lane''s archive floor (issue 699): logged, never applied. One row per source and day, with how many passes brought it. Shown to admins as "arrived after archive".';

COMMENT ON TABLE provider_usage_archive_state IS
  'The provider lane''s archive floor (P12, issues 675 and 699): archived_through is the first day of provider_usage_fact still held; NULL = nothing archived. No writer writes below it (the lane transform, the usage rollup and the unaccounted reconciliation are clamped), and the model and person readers stop at it. Moved only by archive-provider-lane, one month at a time, after every reader of the lane returns the same figures from its floor path as from the lane.';
