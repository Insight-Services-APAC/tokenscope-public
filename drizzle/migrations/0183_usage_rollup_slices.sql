-- 0183: the usage rollup rebuilds the slice that changed (issue 672, rule P5)
--
-- docs/design/ideas/m365-copilot-credits/performance.md, P4 and P5;
-- docs/design/usage-rollup-lane.md.
--
-- Two tables for the usage-rollup worker and one for the freshness figures.
-- None holds usage.
--
-- 1. usage_rollup_slice: WHEN a day's rows for a tool were last rebuilt FOR
--    EVERYONE. Until now "is this day current" was read off refresh_at on the
--    rollup rows themselves, which had two holes:
--      - a rebuild of ONE person (the refresh queue) stamps that person's rows
--        on every day, and the worker's check was "any row of the day is
--        fresh", so one person's rebuild made the day look current for
--        everyone and other people's writes on it were not taken;
--      - a day rebuilt to EMPTY has no row to carry a stamp, so it stayed a
--        candidate until its writes aged out.
--    It also lets a rebuild write only the cells that changed: an unchanged
--    cell keeps its refresh_at, and the proof of currency lives here instead.
--    tool '' = every tool of that day (a whole-day rebuild).
--
-- 2. usage_rollup_rebuild: a request to rebuild a set of people (or everyone),
--    over a day range, for one tool or all. The existing queue
--    (usage_rollup_refresh) can only say "this person, their whole history";
--    it stays, unchanged, for its many writers. This one is for a change that
--    names its range: a provider day revised away for some people today, a
--    backdated assignment later (#676). A request made while a rebuild runs is
--    never lost: `generation` rises each time a pending request is asked for
--    again, and a request for a few people is cleared only at the generation
--    the worker read; a request for everyone, served over several runs, goes
--    back to `rewind_day`, the earliest day asked for since it was picked up.

CREATE TABLE usage_rollup_slice (
  day date NOT NULL,
  tool text NOT NULL,
  rebuilt_at timestamptz NOT NULL,
  PRIMARY KEY (day, tool)
);

ALTER TABLE usage_rollup_slice ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON usage_rollup_slice FROM PUBLIC;
-- Read by everyone: the read gate (server/usage/rollup-gate.ts) asks it in the
-- reader's own transaction, and a row says only that a day was rebuilt.
CREATE POLICY usage_rollup_slice_read ON usage_rollup_slice
  FOR SELECT
  USING (true);
-- Written by the worker only, the same posture as usage_rollup_daily (0136).
CREATE POLICY usage_rollup_slice_write ON usage_rollup_slice
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE usage_rollup_slice IS
  'When usage_rollup_daily was last rebuilt for EVERYONE for a (day, tool); tool '''' = every tool of the day. Written only by a whole-slice rebuild of the usage-rollup worker, never by a rebuild of one person. Proof of currency for the worker''s change signal and the read gate (issue 672).';

-- NOT SEEDED from the rows the rollup already holds. A row's refresh_at cannot
-- say when its day was last rebuilt for everyone: a day whose only rows belong
-- to one person, rebuilt alone since, would be seeded as current for everyone,
-- and a write for somebody else on that day would never be taken. The table
-- starts empty and fills only from real whole-slice rebuilds: the trailing
-- window and the wide pass on the worker's first runs, and any slice with a
-- write inside the signal's lookback. Until a slice has state it is simply not
-- proven current, which costs one rebuild and can hide nothing.

CREATE TABLE usage_rollup_rebuild (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- One pending request per key: asking again widens it and raises generation.
  dedupe_key text NOT NULL UNIQUE,
  -- NULL = everyone.
  people uuid[],
  first_day date NOT NULL,
  last_day date NOT NULL,
  -- NULL = every tool.
  tool text,
  reason text NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  -- The earliest first day asked for since the worker last picked the request
  -- up. A request for everyone is served over several runs, its first_day
  -- moving forward; when it is asked for again meanwhile, the worker goes back
  -- to this day and no further, instead of starting over.
  rewind_day date,
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT usage_rollup_rebuild_span_chk CHECK (first_day <= last_day),
  CONSTRAINT usage_rollup_rebuild_people_chk CHECK (people IS NULL OR cardinality(people) > 0)
);

ALTER TABLE usage_rollup_rebuild ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON usage_rollup_rebuild FROM PUBLIC;
-- Writers: workers and the admin lanes, as for usage_rollup_refresh (0136). A
-- request exposes no usage; its only power is "rebuild these rollup rows",
-- which changes nothing when nothing changed.
CREATE POLICY usage_rollup_rebuild_write_scope ON usage_rollup_rebuild
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin', 'admin'));
-- Readers: a person may see that a request covering THEM is pending. The read
-- gate needs exactly that, to stop serving their figures from rows that are
-- about to be rebuilt.
CREATE POLICY usage_rollup_rebuild_read_own ON usage_rollup_rebuild
  FOR SELECT
  USING (
    people IS NULL
    OR people::text[] @> ARRAY[current_setting('app.user_teammate_id', true)]
  );

COMMENT ON TABLE usage_rollup_rebuild IS
  'Requests to rebuild usage_rollup_daily for a set of people (NULL = everyone), a day range and a tool (NULL = all). Drained by the usage-rollup worker: a small set is rebuilt per person, a large one for everyone in day chunks. Cleared only if generation is unchanged since the worker read it (issue 672; reused by #676).';

-- 3. provider_source_observation: when each provider source was last READ
--    successfully, whatever changed. Until now "when did we last hear from
--    this source" was answered from the newest write instant on its rows,
--    which every run restamped. With unchanged rows no longer rewritten (this
--    issue), those instants say when a row last changed: a quiet weekend would
--    read as a feed that has stopped. kind 'pull' = the provider was asked and
--    answered; 'transform' = provider-transform derived the source's facts.
CREATE TABLE provider_source_observation (
  kind text NOT NULL,
  source text NOT NULL,
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (kind, source),
  CONSTRAINT provider_source_observation_kind_chk CHECK (kind IN ('pull', 'transform'))
);

ALTER TABLE provider_source_observation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON provider_source_observation FROM PUBLIC;
-- Read by everyone: My usage's feed-age line asks it in the reader's own
-- transaction, and a row says only when a source was last read.
CREATE POLICY provider_source_observation_read ON provider_source_observation
  FOR SELECT
  USING (true);
-- Written by the workers only.
CREATE POLICY provider_source_observation_write ON provider_source_observation
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE provider_source_observation IS
  'When each provider source was last read successfully, whether or not any row changed: kind pull (the provider answered) or transform (provider-transform derived its facts). Read by the freshness figures instead of the rows'' own write instants, which since issue 672 move only when a row changes.';
