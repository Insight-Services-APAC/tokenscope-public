-- 0186: usage per Business Unit per day, a table with no person column
-- (issue 671, rule P8 of docs/design/ideas/m365-copilot-credits/performance.md).
--
-- Estate questions (a Business Unit's burn and trend, the Business Unit cards,
-- seasonality across regions, Finance's exempt gap) summed person-day rows of
-- the live view or the rollup for every person in scope. At 14,000 people that
-- is a scan per request. This table holds the same money already summed per
-- (day, tool, region, Business Unit, provenance, basis): about 110,000 rows a
-- year for 50 units.
--
-- WHAT IT IS: usage_rollup_daily under the CURRENT lens (v_usage_rollup_current,
-- mig 0162), summed. Provider rows with a person belong to that person's
-- Business Unit; every other row to the unit stamped on it. The person's region
-- and unit are the ones usage_unit_placement records, the snapshot their usage
-- was summed under, and readers add the people who moved since
-- (server/usage/usage-unit-daily.ts). So for any window, the sum a reader gets by
-- unit equals the sum of v_usage_rollup_current by cost_owning_unit_id, once the
-- worker has no slices waiting (tests pin both).
--
-- WHAT IT IS NOT: the bill. Billed money by the unit that owns the cost is a
-- different unit of account and is never added to this (P8; a test enforces
-- it). Nor can it answer "which people" or "how many people": those are not
-- additive over days and stay on usage_rollup_daily (<= 92 days, top 25).
--
-- basis: how the usage got its project (docs/design/ideas/count-everyone/spec.md
-- section 2). Nothing records it yet, so every row is 'before-basis' ("tagged
-- before <the release that starts recording it>"); #676 adds the other four.
-- The key carries no date on purpose.
--
-- KEPT CURRENT by the usage-rollup worker, in the same run as the rollup:
--   1. every statement that writes usage_rollup_daily marks the (day, tool)
--      slices it touched in usage_unit_dirty (the triggers below), whoever the
--      writer is: the slice rebuild, a person's rebuild, a rebuild request;
--   2. a person who changes region or Business Unit changes the current lens
--      without any rollup write (region applies to all their rows, the unit to
--      their provider rows), so the worker compares usage_unit_placement (the
--      region and unit each person was summed under) with theirs now, and
--      marks every day of theirs dirty;
--   3. the worker rebuilds each dirty slice for every unit from the rollup,
--      newest days first, inside its run budget; a large backlog (a bulk
--      move, a re-seed) drains over several runs.
--   A TRUNCATE of the rollup (the documented re-seed) empties this table too:
--   the rebuild's inserts then mark every slice that has rows again, and a
--   slice that has none is left empty rather than holding old money.
--
-- Readers: the Business Unit, Finance and seasonality reports (issue 671).
--
-- LOCKS: CREATE TRIGGER holds SHARE ROW EXCLUSIVE on usage_rollup_daily until
-- this migration commits, through the one-time build below. Only the
-- usage-rollup worker writes the rollup, so its run waits for the migration
-- (one grouped read of the rollup: seconds on dev, about a minute at 14,000
-- people) and reports read on. That lock is also what keeps a rollup write
-- from slipping between the build and the triggers.

CREATE TABLE usage_unit_daily (
  day date NOT NULL,
  tool text NOT NULL,
  -- Values, not foreign keys: the table is derived from the rollup, whose own
  -- keys already stop a region or unit with usage being deleted. A key here
  -- would also block a delete in the moments after the rollup's rows are gone
  -- and before the worker sums their slices away.
  region_id uuid,
  cost_owning_unit_id uuid,
  usage_provenance text NOT NULL,
  basis text NOT NULL DEFAULT 'before-basis',
  cost_usd numeric(14, 6) NOT NULL,
  tokens bigint NOT NULL,
  record_count integer NOT NULL,
  CONSTRAINT usage_unit_daily_basis_chk
    CHECK (basis IN ('before-basis', 'own-tag', 'own-default', 'assigned', 'none'))
);

CREATE UNIQUE INDEX usage_unit_daily_grain_unique ON usage_unit_daily (
  day,
  tool,
  COALESCE(region_id, '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE(cost_owning_unit_id, '00000000-0000-0000-0000-000000000000'::uuid),
  usage_provenance,
  basis
);
CREATE INDEX usage_unit_daily_cou_day_idx ON usage_unit_daily (cost_owning_unit_id, day);
CREATE INDEX usage_unit_daily_region_day_idx ON usage_unit_daily (region_id, day);

-- The same posture as usage_rollup_daily (0136): the reporting routes read it
-- on the owner connection; only the worker writes it.
ALTER TABLE usage_unit_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON usage_unit_daily FROM PUBLIC;
CREATE POLICY usage_unit_daily_admin_only ON usage_unit_daily
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));

COMMENT ON TABLE usage_unit_daily IS
  'Usage per (day, tool, region, Business Unit, provenance, basis) under the CURRENT lens, each person placed as usage_unit_placement records (readers add moves since). No person column (performance.md P8). Kept by the usage-rollup worker from usage_unit_dirty and usage_unit_placement. Never added to billed money (issue 671).';

-- Slices of usage_rollup_daily written since the worker last summed them.
CREATE TABLE usage_unit_dirty (
  day date NOT NULL,
  tool text NOT NULL,
  marked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  -- When the slice first went out of date. marked_at moves on every re-mark (the
  -- ON CONFLICT update is a row lock the drain relies on); this never does, so
  -- a slice touched again and again still shows how long it has waited
  -- (server/usage/usage-freshness.ts).
  first_marked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (day, tool)
);
ALTER TABLE usage_unit_dirty ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON usage_unit_dirty FROM PUBLIC;
-- The rollup's triggers write here in the role of whoever writes the rollup,
-- which is only the usage-rollup worker: the same admin-only posture (0136).
CREATE POLICY usage_unit_dirty_admin_only ON usage_unit_dirty
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
COMMENT ON TABLE usage_unit_dirty IS
  'A (day, tool) of usage_rollup_daily changed since usage_unit_daily last summed it. Marked by statement triggers on the rollup; drained by the usage-rollup worker (issue 671).';

-- The trigger UPDATEs an existing mark rather than doing nothing: the row lock
-- it takes makes the worker skip that mark (FOR UPDATE SKIP LOCKED) until the
-- writer commits. With DO NOTHING the worker could take the mark, re-sum the
-- day before the write commits, and the write would be left unsummed with no
-- mark.
CREATE FUNCTION usage_unit_mark_dirty() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO usage_unit_dirty (day, tool)
    SELECT DISTINCT day, tool FROM new_rows
    ON CONFLICT (day, tool) DO UPDATE SET marked_at = statement_timestamp();
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    INSERT INTO usage_unit_dirty (day, tool)
    SELECT DISTINCT day, tool FROM old_rows
    ON CONFLICT (day, tool) DO UPDATE SET marked_at = statement_timestamp();
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER usage_rollup_daily_unit_dirty_ins
  AFTER INSERT ON usage_rollup_daily
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION usage_unit_mark_dirty();
CREATE TRIGGER usage_rollup_daily_unit_dirty_upd
  AFTER UPDATE ON usage_rollup_daily
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION usage_unit_mark_dirty();
CREATE TRIGGER usage_rollup_daily_unit_dirty_del
  AFTER DELETE ON usage_rollup_daily
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION usage_unit_mark_dirty();

-- TRUNCATE fires no row-level or DELETE trigger. The rollup is truncated only
-- to rebuild it from scratch, so the sums go with it; the rebuild marks again.
CREATE FUNCTION usage_unit_clear_on_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM usage_unit_daily;
  DELETE FROM usage_unit_dirty;
  RETURN NULL;
END;
$$;

CREATE TRIGGER usage_rollup_daily_unit_truncate
  AFTER TRUNCATE ON usage_rollup_daily
  FOR EACH STATEMENT EXECUTE FUNCTION usage_unit_clear_on_truncate();

-- The region and Business Unit each person's usage was last summed under.
-- It holds a row for EVERY person, so it must never stop a person, a region or
-- a unit from being deleted: the person's row goes with them, and the region
-- and unit are recorded values to compare, not references.
CREATE TABLE usage_unit_placement (
  teammate_id uuid PRIMARY KEY REFERENCES teammate(id) ON DELETE CASCADE,
  region_id uuid,
  cost_owning_unit_id uuid
);
ALTER TABLE usage_unit_placement ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON usage_unit_placement FROM PUBLIC;
CREATE POLICY usage_unit_placement_admin_only ON usage_unit_placement
  FOR ALL
  USING (current_setting('app.user_role', true) IN ('global-finops', 'platform-admin'));
COMMENT ON TABLE usage_unit_placement IS
  'The region (teammate.region_id) and Business Unit (v_org_unit_cost_owner of the person''s org unit) under which usage_unit_daily last summed each person''s usage. The usage-rollup worker compares them with the person''s placement now to find moves (issue 671).';

-- Built once, here.
INSERT INTO usage_unit_placement (teammate_id, region_id, cost_owning_unit_id)
SELECT t.id, t.region_id, c.cost_owning_unit_id
  FROM teammate t
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id;

-- Summed under the snapshot just recorded (the drain's lens, snapshotLensRows in
-- server/usage/usage-unit-daily.ts), not the live placement: a move committed
-- between these two statements is then an ordinary mover the readers correct,
-- not a move counted twice.
INSERT INTO usage_unit_daily
  (day, tool, region_id, cost_owning_unit_id, usage_provenance, basis, cost_usd, tokens, record_count)
SELECT r.day, r.tool,
       CASE WHEN p.teammate_id IS NULL THEN t.region_id ELSE p.region_id END,
       CASE WHEN r.usage_provenance <> 'provider-usage' THEN r.cost_owning_unit_id
            WHEN p.teammate_id IS NULL THEN c.cost_owning_unit_id
            ELSE p.cost_owning_unit_id END,
       r.usage_provenance, 'before-basis',
       SUM(r.cost_usd), SUM(r.tokens), SUM(r.record_count)
  FROM usage_rollup_daily r
  LEFT JOIN usage_unit_placement p ON p.teammate_id = r.teammate_id
  LEFT JOIN teammate t ON t.id = r.teammate_id
  LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
 GROUP BY 1, 2, 3, 4, 5;
