-- 0189 — provider_usage_fact is partitioned by month on `date` (issue 675,
-- performance.md section 1a and P3).
--
-- The provider lane holds one row per person, day, tool, model and cost type
-- for everyone a provider reports, including people TokenScope has never seen:
-- at 14,000 people per provider it grows by millions of rows a year. Monthly
-- partitions let a windowed read touch only its months, and let retention
-- (issue 675's archive floor, a later migration) retire a month whole.
--
-- The shape is mig 0055's for attribution_record: create the parent, its
-- monthly partitions and a DEFAULT one, copy, swap, rebuild the dependants.
-- Differences, each on purpose:
--   - The partition key is a DATE, so the bounds are plain dates: no session
--     time zone can shift them (0055 needed explicit +00 timestamptz literals).
--   - The four dependent views are captured and recreated from the database's
--     own definitions (pg_get_viewdef, as pg_dump does), with their options
--     (security_invoker) and comments, rather than retyped: v_complete_usage
--     is some 250 lines with a long history, and a retyped copy that drifted
--     from the deployed one would change every report. They are recreated by
--     name, so they bind to the new table. Any OTHER view on the table makes
--     the DROP fail, and the migration with it, rather than vanish silently.
--   - Column and table comments are carried over the same way.
--   - Indexes are built after the copy (one pass per index, not per row).
--
-- Kept exactly: every column, type and default; every CHECK; the six foreign
-- keys out (nothing references this table); the grain key (it already holds
-- `date`, so it stays the upsert's ON CONFLICT arbiter, server/workers/
-- provider-fact.ts); every index, including 0188's three; REVOKE ALL FROM
-- PUBLIC (0118). The primary key becomes (id, date): a partitioned table's
-- unique keys must contain the partition key; `id` stays a fresh uuid per row.
-- No RLS, no triggers, as before (0118 says why).
--
-- One transaction (drizzle/migrate.ts). Every lock it needs is taken FIRST, in
-- one statement, so it either has them all before any work or fails fast
-- (migrate.ts's lock_timeout) and is retried without having copied anything.
-- The table: exclusive, so a provider transform running during the deploy
-- waits for the swap rather than writing into the old table. NOT its views: a
-- LOCK on a view locks every table the view reads (v_complete_usage reads
-- attribution_record, actual_spend, teammate and more), which would stop the
-- whole application. A reader holding a view while this waits for it can
-- deadlock with the drop below; Postgres breaks that and migrate.ts retries it
-- (40P01), before anything is copied.
-- The five tables the foreign keys reference: SHARE ROW EXCLUSIVE, what adding
-- a foreign key takes on them anyway.
--
-- HOW LONG (an estimate, not measured: the volume gate seeds after migrations).
-- Reads and writes of the provider lane, and writes to teammate, org_unit,
-- region, provider_org and provider_enterprise, wait until it commits. The work
-- is one copy (the checks are declared on the table, so the copy enforces them
-- in the same pass), eight index builds, six foreign-key validations, the views
-- and ANALYZE. The gate inserts 1.64 million provider rows in about 61 s with
-- the indexes in place, so 2.5 million rows (14,000 people, 90 days) should be
-- of the order of two to three minutes. A development deployment's lane is
-- small (seconds). A large deployment should deploy this release at a quiet
-- hour: report pages that read the provider lane wait, and may hit the 30 s
-- statement limit, while it runs.

LOCK TABLE provider_usage_fact IN ACCESS EXCLUSIVE MODE;
LOCK TABLE teammate, org_unit, region, provider_org, provider_enterprise
  IN SHARE ROW EXCLUSIVE MODE;

-- ── 1. Capture the dependent views, then drop them (dependants first) ───────
CREATE TEMP TABLE _0189_views ON COMMIT DROP AS
SELECT ord, c.relname AS name,
       pg_get_viewdef(c.oid) AS def,
       c.reloptions AS options,
       obj_description(c.oid, 'pg_class') AS comment
  FROM (VALUES (1, 'v_complete_usage'), (2, 'v_complete_usage_current'),
               (3, 'v_provider_usage_fact_current'), (4, 'v_usage_month_floor')) AS v(ord, name)
  JOIN pg_class c ON c.relname = v.name AND c.relkind = 'v'
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public';

DO $$
BEGIN
  IF (SELECT count(*) FROM _0189_views) <> 4 THEN
    RAISE EXCEPTION '0189: expected the four dependent views, found %', (SELECT array_agg(name) FROM _0189_views);
  END IF;
END $$;

DROP VIEW v_complete_usage_current;
DROP VIEW v_complete_usage;
DROP VIEW v_provider_usage_fact_current;
DROP VIEW v_usage_month_floor;

-- Comments of the table and its columns, to carry over.
CREATE TEMP TABLE _0189_comments ON COMMIT DROP AS
SELECT a.attname AS col, col_description(a.attrelid, a.attnum) AS comment
  FROM pg_attribute a
 WHERE a.attrelid = 'provider_usage_fact'::regclass AND a.attnum > 0 AND NOT a.attisdropped
   AND col_description(a.attrelid, a.attnum) IS NOT NULL
UNION ALL
SELECT NULL, obj_description('provider_usage_fact'::regclass, 'pg_class');

-- ── 2. Move the old table aside and free the canonical names ────────────────
ALTER TABLE provider_usage_fact RENAME TO provider_usage_fact_old;

ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_pkey;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_identity_chk;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_measure_chk;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_shape_chk;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_github_money_grain_chk;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_web_search_chk;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_context_window_shape_chk;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_provider_org_id_fkey;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_provider_enterprise_id_fkey;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_teammate_id_fkey;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_region_id_fkey;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_org_unit_id_fkey;
ALTER TABLE provider_usage_fact_old DROP CONSTRAINT provider_usage_fact_cost_owning_unit_id_fkey;
DROP INDEX provider_usage_fact_grain_uidx;
DROP INDEX provider_usage_fact_teammate_date_tool_idx;
DROP INDEX provider_usage_fact_date_idx;
DROP INDEX provider_usage_fact_date_utc_idx;
DROP INDEX provider_usage_fact_pulled_at_idx;
DROP INDEX provider_usage_fact_unpersoned_unit_date_idx;
DROP INDEX provider_usage_fact_provider_date_idx;
DROP INDEX provider_usage_fact_source_pulled_at_idx;

-- ── 3. The partitioned parent ───────────────────────────────────────────────
CREATE TABLE provider_usage_fact (
  id                     uuid NOT NULL DEFAULT gen_random_uuid(),
  raw_batch_id           uuid,
  source                 text NOT NULL,
  provider               text NOT NULL,
  provider_org_id        uuid,
  provider_enterprise_id uuid,
  teammate_id            uuid,
  actor_ref              text,
  date                   date NOT NULL,
  tool                   text NOT NULL,
  model                  text,
  cost_type              text,
  region_id              uuid,
  org_unit_id            uuid,
  cost_owning_unit_id    uuid,
  dimension_source       text NOT NULL DEFAULT 'ingest-snapshot',
  cost_usd               numeric(14, 6),
  currency               text NOT NULL DEFAULT 'USD',
  input_tokens           bigint,
  output_tokens          bigint,
  cache_read_tokens      bigint,
  cache_creation_tokens  bigint,
  requests               bigint,
  pulled_at              timestamptz NOT NULL DEFAULT now(),
  data_refreshed_at      timestamptz,
  web_search_requests    bigint,
  context_window         text,
  CONSTRAINT provider_usage_fact_pkey PRIMARY KEY (id, date),
  -- The six checks, as 0118, 0120, 0122 and 0127 wrote them. Declared here, so
  -- the copy enforces them as it inserts instead of six scans afterwards.
  CONSTRAINT provider_usage_fact_identity_chk
    CHECK (teammate_id IS NOT NULL OR nullif(btrim(actor_ref), '') IS NOT NULL),
  CONSTRAINT provider_usage_fact_measure_chk
    CHECK (
      (cost_type IS NULL AND cost_usd IS NULL)
      OR (cost_type IS NOT NULL AND input_tokens IS NULL AND output_tokens IS NULL
          AND cache_read_tokens IS NULL AND cache_creation_tokens IS NULL)
    ),
  CONSTRAINT provider_usage_fact_shape_chk
    CHECK (
      nullif(btrim(tool), '') IS NOT NULL
      AND (model IS NULL OR nullif(btrim(model), '') IS NOT NULL)
      AND (cost_type IS NULL OR nullif(btrim(cost_type), '') IS NOT NULL)
      AND COALESCE(cost_usd, 0) >= 0
      AND COALESCE(input_tokens, 0) >= 0 AND COALESCE(output_tokens, 0) >= 0
      AND COALESCE(cache_read_tokens, 0) >= 0 AND COALESCE(cache_creation_tokens, 0) >= 0
    ),
  CONSTRAINT provider_usage_fact_github_money_grain_chk
    CHECK (provider <> 'github' OR model IS NULL OR cost_usd IS NULL),
  CONSTRAINT provider_usage_fact_web_search_chk
    CHECK (COALESCE(web_search_requests, 0) >= 0),
  CONSTRAINT provider_usage_fact_context_window_shape_chk
    CHECK (context_window IS NULL OR nullif(btrim(context_window), '') IS NOT NULL)
) PARTITION BY RANGE (date);

-- The old table's column list must be exactly this one, in this order, or the
-- copy below would misplace values: compare them before copying.
DO $$
DECLARE
  old_cols text;
  new_cols text;
BEGIN
  SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' ORDER BY attnum) INTO old_cols
    FROM pg_attribute WHERE attrelid = 'provider_usage_fact_old'::regclass AND attnum > 0 AND NOT attisdropped;
  SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' ORDER BY attnum) INTO new_cols
    FROM pg_attribute WHERE attrelid = 'provider_usage_fact'::regclass AND attnum > 0 AND NOT attisdropped;
  IF old_cols IS DISTINCT FROM new_cols THEN
    RAISE EXCEPTION '0189: column lists differ. old: % / new: %', old_cols, new_cols;
  END IF;
END $$;

-- Monthly partitions from the earliest month held (or June 2025, whichever is
-- earlier) through December 2027, as 0055 did, and a DEFAULT one for anything
-- outside them. Storage parameters go on the leaves (0055: the parent has no
-- storage of its own).
DO $$
DECLARE
  m date := LEAST(
    COALESCE((SELECT date_trunc('month', MIN(date))::date FROM provider_usage_fact_old), date '2025-06-01'),
    date '2025-06-01');
  part text;
BEGIN
  WHILE m < date '2028-01-01' LOOP
    part := 'provider_usage_fact_' || to_char(m, 'YYYY_MM');
    EXECUTE format('CREATE TABLE %I PARTITION OF provider_usage_fact FOR VALUES FROM (%L) TO (%L)',
                   part, m, (m + interval '1 month')::date);
    EXECUTE format('ALTER TABLE %I SET (autovacuum_vacuum_insert_scale_factor = 0.05)', part);
    m := (m + interval '1 month')::date;
  END LOOP;
END $$;
CREATE TABLE provider_usage_fact_default PARTITION OF provider_usage_fact DEFAULT;
ALTER TABLE provider_usage_fact_default SET (autovacuum_vacuum_insert_scale_factor = 0.05);

-- ── 4. Copy ─────────────────────────────────────────────────────────────────
INSERT INTO provider_usage_fact SELECT * FROM provider_usage_fact_old;

DO $$
BEGIN
  IF (SELECT count(*) FROM provider_usage_fact) <> (SELECT count(*) FROM provider_usage_fact_old) THEN
    RAISE EXCEPTION '0189: copied row count differs from the old table';
  END IF;
END $$;

DROP TABLE provider_usage_fact_old;

-- ── 5. Indexes on the parent (they reach every partition), then the keys ──
-- The grain key, as 0127 left it. It holds `date` as a plain column, which a
-- unique index on a partitioned table needs.
CREATE UNIQUE INDEX provider_usage_fact_grain_uidx ON provider_usage_fact (
  source,
  COALESCE(teammate_id::text, 'actor:' || lower(actor_ref)),
  date, tool, COALESCE(model, ''), COALESCE(cost_type, ''), COALESCE(context_window, '')
);
CREATE INDEX provider_usage_fact_teammate_date_tool_idx
  ON provider_usage_fact (teammate_id, date, tool)
  WHERE teammate_id IS NOT NULL;
CREATE INDEX provider_usage_fact_date_idx ON provider_usage_fact (date);
CREATE INDEX provider_usage_fact_date_utc_idx
  ON provider_usage_fact ((date::timestamp AT TIME ZONE 'UTC'));
CREATE INDEX provider_usage_fact_pulled_at_idx ON provider_usage_fact (pulled_at);
CREATE INDEX provider_usage_fact_unpersoned_unit_date_idx
  ON provider_usage_fact (cost_owning_unit_id, date)
  WHERE teammate_id IS NULL;
CREATE INDEX provider_usage_fact_provider_date_idx ON provider_usage_fact (provider, date);
CREATE INDEX provider_usage_fact_source_pulled_at_idx ON provider_usage_fact (source, pulled_at);

-- The foreign keys after the indexes, so each is validated in one pass over
-- rows that are already in place.
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_provider_org_id_fkey
  FOREIGN KEY (provider_org_id) REFERENCES provider_org(id);
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_provider_enterprise_id_fkey
  FOREIGN KEY (provider_enterprise_id) REFERENCES provider_enterprise(id);
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_teammate_id_fkey
  FOREIGN KEY (teammate_id) REFERENCES teammate(id);
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_region_id_fkey
  FOREIGN KEY (region_id) REFERENCES region(id);
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_org_unit_id_fkey
  FOREIGN KEY (org_unit_id) REFERENCES org_unit(id);
ALTER TABLE provider_usage_fact ADD CONSTRAINT provider_usage_fact_cost_owning_unit_id_fkey
  FOREIGN KEY (cost_owning_unit_id) REFERENCES org_unit(id);

REVOKE ALL ON TABLE provider_usage_fact FROM PUBLIC;

-- Comments, as they were.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT col, comment FROM _0189_comments WHERE comment IS NOT NULL LOOP
    IF r.col IS NULL THEN
      EXECUTE format('COMMENT ON TABLE provider_usage_fact IS %L', r.comment);
    ELSE
      EXECUTE format('COMMENT ON COLUMN provider_usage_fact.%I IS %L', r.col, r.comment);
    END IF;
  END LOOP;
END $$;

-- ── 6. The views, recreated from their own definitions, in dependency order ─
DO $$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM _0189_views ORDER BY ord LOOP
    EXECUTE format('CREATE VIEW %I%s AS %s', v.name,
                   CASE WHEN v.options IS NULL THEN ''
                        ELSE ' WITH (' || array_to_string(v.options, ', ') || ')' END,
                   v.def);
    IF v.comment IS NOT NULL THEN
      EXECUTE format('COMMENT ON VIEW %I IS %L', v.name, v.comment);
    END IF;
  END LOOP;
END $$;

-- Autovacuum never analyses a partitioned parent (0172), and the planner's
-- estimates for the views above read the parent's statistics.
ANALYZE provider_usage_fact;
