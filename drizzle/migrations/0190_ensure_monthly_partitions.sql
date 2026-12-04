-- 0190 — the two partitioned lanes are kept up by the database: their monthly
-- partitions are created ahead of time, and their parents' statistics are
-- refreshed (issue 675).
--
-- attribution_record (0055) and provider_usage_fact (0189) have monthly
-- partitions through December 2027 and a DEFAULT partition, and nothing made
-- more: from January 2028 every row would land in the DEFAULT one, unpruned,
-- and a month could then no longer be given its own partition (Postgres refuses
-- a new partition whose range the DEFAULT one already holds rows of). And
-- autovacuum never analyses a partitioned parent (0172), so the whole-table
-- statistics the planner uses for reads that cannot prune (the views over the
-- lanes) would stay as the migration left them while the lanes grow.
--
-- Both need the parent's owner, and the app and its workers may connect as the
-- non-owner role (drizzle/provision-app-role.ts). So they are SECURITY DEFINER
-- functions, owned by the migration's (owning) role, that a worker calls: the
-- shape 0111 sanctioned. Each does one fixed thing to two fixed tables.

-- ── ensure_monthly_partitions ───────────────────────────────────────────────
-- Creates the missing partitions from the current UTC month to `months_ahead`
-- months on (1 to 12). Reports, per table: how many it made; how many it could
-- not, with the first reason (SQLSTATE and message), also raised as a WARNING
-- into the server log; and the rows in the DEFAULT partition, which should stay
-- 0 (more is the sign ahead-creation is not keeping up). A partition is "there"
-- only when a table of that name is attached to the parent; a same-named table
-- that is not is a failure, reported. Nothing is raised for a partition, so the
-- caller's run never fails for one; the next call tries again. lock_timeout
-- bounds each wait for the parent's lock behind a long read.

DROP FUNCTION IF EXISTS ensure_monthly_partitions(int);

CREATE FUNCTION ensure_monthly_partitions(months_ahead int DEFAULT 3)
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
      ('attribution_record', true)) AS x(name, tz)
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

COMMENT ON FUNCTION ensure_monthly_partitions(int) IS
  'Creates the missing monthly partitions of provider_usage_fact and attribution_record from the current UTC month to months_ahead on (1 to 12), as the owner. Returns per table: created; failed, with the first reason in last_error (reported and logged as a WARNING, never raised; retried next call); and the rows in its DEFAULT partition (should stay 0; NULL when it could not be counted). Called by the usage-rollup worker each run (mig 0190, issue 675).';

-- ── analyze_partitioned_lanes ───────────────────────────────────────────────
-- ANALYZE of the two parents (each samples across its partitions). The worker
-- calls it once a UTC day, in the rollup's wide pass.

CREATE OR REPLACE FUNCTION analyze_partitioned_lanes()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
BEGIN
  ANALYZE public.provider_usage_fact;
  ANALYZE public.attribution_record;
END;
$$;

COMMENT ON FUNCTION analyze_partitioned_lanes() IS
  'ANALYZE of the partitioned parents provider_usage_fact and attribution_record, as the owner: autovacuum never analyses a partitioned parent (0172). Called once a UTC day by the usage-rollup worker (mig 0190, issue 675).';

-- ── Who may call them ───────────────────────────────────────────────────────
-- Every role, as 0111 grants: each function does only what the owner would do
-- anyway (the next months' partitions of two fixed tables; ANALYZE of them),
-- with no input but a bounded month count. Granting only the app role would
-- miss a deployment whose app role is created after this migration
-- (drizzle/provision-app-role.ts grants no function privileges), and then the
-- ahead-creation would quietly stop.
REVOKE ALL ON FUNCTION ensure_monthly_partitions(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION analyze_partitioned_lanes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_monthly_partitions(int) TO PUBLIC;
GRANT EXECUTE ON FUNCTION analyze_partitioned_lanes() TO PUBLIC;
