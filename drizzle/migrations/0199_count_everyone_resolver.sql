-- 0199: Count everyone, the resolver (issue 676).
--
-- docs/design/ideas/count-everyone/spec.md sections 4 and 7. Every change that
-- can move where a person's usage goes (an assignment saved, accepted, ended,
-- deleted or left; a default changed; a person joining or leaving a unit; a
-- unit moved; membership changed) resolves the people it touches in the SAME
-- transaction. Resolving rewrites the person's effective rows and asks the
-- usage rollup to rebuild exactly the days whose answer changed, so the rollup
-- and the records cannot drift apart.
--
-- Two kinds of day are never changed by it (spec section 4, "How the freeze is
-- kept"): days below the edit floor (the retention floor, or an archive floor
-- if nearer), and a share on an ENDED project for the days up to its end. The
-- totals are rebuilt from their sources and cannot remember, so the freeze is
-- kept here, where changes are written: the old share is carried over on
-- those days, and whatever wins now gets only the part that share leaves.
--
-- A CHANGE WAITING ON AN ASSIGNMENT (0198, replaces_id) is a row of its own
-- and stays out of all of this until it is accepted: it has no members, it is
-- never a candidate (candidates are 'active'; a change is 'waiting', then
-- 'declined' or 'deleted', or gone once applied), and nobody is resolved for
-- it. It holds only claims, in its assignment's group, so the days, people and
-- tools it asks for cannot be taken by a third assignment while it waits, and
-- it never collides with the assignment it would change. Accepting it writes
-- it onto that assignment (server/assignments/service.ts applyChange), which
-- is then saved like any other edit.
--
-- THE PREVIEW SWITCH (the product owner's ruling, 21 Nov 2026). Assignments and
-- defaults place usage only while the `ai-budget` switch is stored as on
-- (usage_placing, below). While it is off nothing is a candidate, so a person
-- resolved then keeps only what the freeze keeps; the assignments, defaults,
-- members and leaves themselves stay as they are stored. The route that saves
-- the switch resolves everyone they name or place, in its own transaction
-- (usage_switch_resolve), so turning it off takes that usage off its projects
-- and turning it on puts it back.
--
-- Locks, always taken in this order, so two changes cannot wait on each other:
--   S. the switch's own row (usage_switch_lock: FOR SHARE on 0178's 'policy'
--      row), before every other lock here, by everything that resolves anyone:
--      the service's write transactions take it as their first statement
--      (server/assignments/http.ts), the triggers and the resolver take it
--      before lock 2 or 3. Saving the switch updates that row, so it waits for
--      every such transaction to end, and those that start meanwhile wait for
--      it and then read the new value. Without it a save or a directory read
--      that had read "on" could place a person the switch's own pass never
--      saw. Until the row exists (no switch ever saved) there is nothing to
--      lock and nothing placed.
--   0. 'usage_tools': shared while an assignment's claims are written,
--      exclusive while a new tool joins the all-tools claims. Without it a tool
--      added while an all-tools assignment is being narrowed could leave a
--      claim behind for an assignment that no longer covers the tool.
--   1. 'usage_claim:<target>': one per target of an assignment being saved, in
--      target order, so the second of two conflicting saves waits and is then
--      refused (23P01) instead of deadlocking inside the exclusion constraint.
--   2. 'usage_unit_members': exclusive while an assignment that names UNITS has
--      its members read from the placements or its people resolved; shared
--      while a placement changes. Without it an assignment saved while a person
--      moves into its unit could miss them (neither transaction sees the
--      other's uncommitted rows). An assignment that names only people never
--      takes it: its members do not depend on anyone's placement.
--   3. 'usage_resolve:<slot>': one resolver per person at a time. A person's
--      slot is one of 256, from their id (usage_resolve_lock_key), NOT a lock
--      of their own: a transaction's advisory locks live in the server's
--      shared lock table until it ends, and a directory read that places
--      14,000 people in one transaction ran it out of memory with a lock per
--      person (SQLSTATE 53200; the volume gate, 21 Nov 2026). With slots a
--      transaction holds at most 256 however many people it resolves; two
--      people who share a slot wait for each other, nothing more. Every
--      STATEMENT takes its slots in rising key order, so two statements
--      cannot wait on each other for them: usage_resolve_people (a save, a
--      placement, a unit move) takes all of its people's slots first and then
--      resolves them; the project_assignment trigger resolves its people one
--      by one in slot order, each slot taken as its person is reached. Each
--      trigger runs once per statement over the people the statement changed.
-- A save goes tools, claims, members, resolve (server/assignments/service.ts
-- syncAndResolve). What the order does not cover, and what happens then:
--   - a transaction that makes SEVERAL statements each resolving people (two
--     membership writes, two placement writes) holds lock 3 for the first
--     statement's people while it asks for the second's, in the order it wrote
--     them, and can meet a save or another such transaction coming the other
--     way;
--   - a transaction that first changes a person's project membership or
--     default (lock 3) and then their placement (lock 2) can meet a save of an
--     assignment naming units.
-- Postgres ends one of the two with a deadlock error (40P01), its transaction
-- rolls back and nothing is half-written.

-- ── Shared pieces ───────────────────────────────────────────────────────────

-- "Today" is the UTC day, owned by the database clock here because every
-- caller is a write in a transaction (docs/design/clock-and-day-boundary.md).
CREATE FUNCTION usage_today() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'UTC')::date $$;

-- The oldest day anyone may change (performance.md P12): 13 months back, or an
-- archive floor if that is nearer. Both floors are "the first day still held"
-- (0191 for the provider lane; 0056's is an instant, so a floor part-way
-- through a day makes the next day the first whole one). The editor shows it
-- as "the earliest date it will accept".
CREATE FUNCTION usage_edit_floor() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT GREATEST(
    (usage_today() - interval '13 months')::date,
    COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date),
    COALESCE((SELECT ((archived_through + interval '1 day' - interval '1 microsecond') AT TIME ZONE 'UTC')::date
                FROM ledger_archive_state WHERE id = 'singleton'), '-infinity'::date)
  )
$$;

-- The UTC day a project ended, if it has ended ("ended" is the product's own
-- test: end date in the past, no grace). NULL while it runs.
CREATE FUNCTION project_ended_day(p uuid) RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT (pr.end_date AT TIME ZONE 'UTC')::date
    FROM project pr
   WHERE pr.id = p AND pr.end_date IS NOT NULL AND pr.end_date < now()
$$;

-- requestRollupRebuild (server/usage/rollup-rebuild.ts) for SQL callers. The
-- same upsert: one pending request per key, widened and re-generationed. One
-- difference: a request that would name more than 1,000 people becomes
-- "everyone". The worker rebuilds for everyone above its own switch (200)
-- anyway, and it keeps the merge of a shared key cheap however many people
-- change in one go (a first directory read with assignments in place).
CREATE FUNCTION request_rollup_rebuild(
  k text, people uuid[], first_day date, last_day date, tool text, reason text
) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO usage_rollup_rebuild AS r (dedupe_key, people, first_day, last_day, tool, reason)
  VALUES (k, CASE WHEN cardinality(people) > 1000 THEN NULL ELSE people END, first_day, last_day, tool, reason)
  ON CONFLICT (dedupe_key) DO UPDATE SET
    people = CASE
      WHEN r.people IS NULL OR EXCLUDED.people IS NULL THEN NULL
      WHEN cardinality(r.people) + cardinality(EXCLUDED.people) > 1000 THEN NULL
      ELSE (SELECT array_agg(DISTINCT x) FROM unnest(r.people || EXCLUDED.people) AS x)
    END,
    first_day = LEAST(r.first_day, EXCLUDED.first_day),
    last_day = GREATEST(r.last_day, EXCLUDED.last_day),
    tool = CASE WHEN r.tool IS NOT DISTINCT FROM EXCLUDED.tool THEN r.tool ELSE NULL END,
    reason = EXCLUDED.reason,
    rewind_day = LEAST(COALESCE(r.rewind_day, EXCLUDED.first_day), EXCLUDED.first_day),
    generation = r.generation + 1,
    requested_at = statement_timestamp()
$$;

-- Whether assignments and defaults place usage: the `ai-budget` switch as it
-- is STORED (0178). The deployment's offer (NUXT_PREVIEW_FEATURES) is not
-- visible here; a deployment that stops offering the preview while it is
-- switched on keeps placing (docs/wiki/Background-Workers.md says to switch it
-- off first).
--
-- Both functions run as their owner (SECURITY DEFINER, empty search_path, as
-- 0111): the answer and the lock must be the same whoever's statement fires a
-- trigger. A row lock is subject to the table's write policy (0178: admins
-- only), so taken as the caller it would silently lock nothing for anyone else
-- the day row security is enforced for the app's connection. Neither function
-- takes an argument or returns anything but the one boolean every signed-in
-- request already reads.
CREATE FUNCTION usage_placing() RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE((SELECT s.ai_budget FROM public.preview_feature_setting s WHERE s.key = 'policy'), false)
$$;

-- Lock S (file header).
CREATE FUNCTION usage_switch_lock() RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.preview_feature_setting s WHERE s.key = 'policy' FOR SHARE;
END $$;

-- ── The overlap guard's claims ──────────────────────────────────────────────
-- Rewritten from the assignment on every save. Only waiting and active
-- assignments hold claims, so a declined, lapsed or deleted one frees its days.
CREATE FUNCTION usage_assignment_sync_claims(aid uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  a usage_assignment%ROWTYPE;
  k text;
BEGIN
  -- Lock 0 (file header), before the tools are read: a tool being added right
  -- now either is seen below or waits and then sees this assignment as saved.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('usage_tools', 0));
  SELECT * INTO a FROM usage_assignment WHERE id = aid;
  DELETE FROM usage_assignment_claim WHERE assignment_id = aid;
  IF a.id IS NULL OR a.status NOT IN ('waiting', 'active') THEN RETURN; END IF;
  -- A chosen tool must be a known one: a tool added later joins every
  -- all-tools claim (below), which could not then collide with this one.
  IF a.tools IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(a.tools) x WHERE NOT EXISTS (SELECT 1 FROM usage_tool ut WHERE ut.tool = x)
  ) THEN
    RAISE EXCEPTION 'usage_assignment %: a chosen tool is not in usage_tool', aid
      USING ERRCODE = 'check_violation';
  END IF;
  -- Lock 1 (file header): one save per target at a time, in target order.
  FOR k IN
    SELECT DISTINCT CASE WHEN t.teammate_id IS NOT NULL THEN 'p:' || t.teammate_id ELSE 'u:' || t.org_unit_id END
      FROM usage_assignment_target t WHERE t.assignment_id = aid
     ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('usage_claim:' || k, 0));
  END LOOP;
  INSERT INTO usage_assignment_claim (assignment_id, target_key, tool, period, group_id)
  SELECT aid, q.target_key, q.tool, daterange(a.from_day, a.to_day, '[]'), COALESCE(a.replaces_id, a.id)
    FROM (
      SELECT CASE WHEN t.teammate_id IS NOT NULL THEN 'p:' || t.teammate_id ELSE 'u:' || t.org_unit_id END AS target_key,
             tl.tool
        FROM usage_assignment_target t
       CROSS JOIN LATERAL (
         SELECT ut.tool FROM usage_tool ut WHERE a.tools IS NULL
         UNION
         SELECT x FROM unnest(a.tools) AS x WHERE a.tools IS NOT NULL
       ) tl
       WHERE t.assignment_id = aid
    ) q
   ORDER BY q.target_key, q.tool;
END $$;

-- A tool connected later joins every all-tools claim. Lock 0 (file header),
-- exclusive: every save in flight has committed before the assignments are
-- read here, and a save that starts meanwhile waits and then sees the tool.
CREATE FUNCTION usage_tool_added() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('usage_tools', 0));
  INSERT INTO usage_assignment_claim (assignment_id, target_key, tool, period, group_id)
  SELECT a.id,
         CASE WHEN t.teammate_id IS NOT NULL THEN 'p:' || t.teammate_id ELSE 'u:' || t.org_unit_id END,
         NEW.tool,
         daterange(a.from_day, a.to_day, '[]'),
         COALESCE(a.replaces_id, a.id)
    FROM usage_assignment a
    JOIN usage_assignment_target t ON t.assignment_id = a.id
   WHERE a.tools IS NULL AND a.status IN ('waiting', 'active');
  RETURN NULL;
END $$;
CREATE TRIGGER usage_tool_added AFTER INSERT ON usage_tool
  FOR EACH ROW EXECUTE FUNCTION usage_tool_added();

-- ── Who an assignment covers ────────────────────────────────────────────────
-- Named people: from the assignment's start ('-infinity' = "from its start",
-- so editing the start moves them with it). Units: the people placed in the
-- unit or below it now, from the assignment's start; people who join later
-- get their own row from their join day (the placement trigger below). Rows
-- for targets no longer on the assignment are removed. Existing rows are kept,
-- so a re-save never rewrites who joined when.
-- A unit taken off an assignment and put back starts again: everyone in it then
-- counts from the assignment's start, also people who joined after it.
CREATE FUNCTION usage_assignment_sync_members(aid uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A waiting change (0198, replaces_id) covers nobody: its people become
  -- members of the assignment when the change is accepted and written onto it.
  IF EXISTS (SELECT 1 FROM usage_assignment a WHERE a.id = aid AND a.replaces_id IS NOT NULL) THEN
    RETURN;
  END IF;
  -- Lock 2 (file header), when the assignment names a unit. Taken before the
  -- placements are read: this statement's snapshot is newer than any placement
  -- change that held the lock, and a placement change that waits for it sees
  -- this assignment. Named people do not depend on anyone's placement.
  IF EXISTS (SELECT 1 FROM usage_assignment_target t
              WHERE t.assignment_id = aid AND t.org_unit_id IS NOT NULL) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('usage_unit_members', 0));
  END IF;

  DELETE FROM usage_assignment_member m
   WHERE m.assignment_id = aid
     AND NOT EXISTS (
       SELECT 1 FROM usage_assignment_target t
        WHERE t.assignment_id = aid
          AND ((m.via_unit_id IS NULL AND t.teammate_id = m.teammate_id)
            OR (m.via_unit_id IS NOT NULL AND t.org_unit_id = m.via_unit_id)));

  INSERT INTO usage_assignment_member (assignment_id, teammate_id, via_unit_id, rank, from_day, to_day)
  SELECT aid, t.teammate_id, NULL, 1000, '-infinity'::date, NULL
    FROM usage_assignment_target t
   WHERE t.assignment_id = aid AND t.teammate_id IS NOT NULL
  ON CONFLICT DO NOTHING;

  INSERT INTO usage_assignment_member (assignment_id, teammate_id, via_unit_id, rank, from_day, to_day)
  SELECT aid, tm.id, t.org_unit_id, nlevel(u.path), '-infinity'::date, NULL
    FROM usage_assignment_target t
    JOIN org_unit u ON u.id = t.org_unit_id
    JOIN org_unit pu ON pu.path <@ u.path AND pu.region_id = u.region_id
    JOIN teammate tm ON tm.org_unit_id = pu.id AND NOT tm.provisional
   WHERE t.assignment_id = aid
     AND NOT EXISTS (
       SELECT 1 FROM usage_assignment_member m
        WHERE m.assignment_id = aid AND m.teammate_id = tm.id AND m.via_unit_id = t.org_unit_id)
  ON CONFLICT DO NOTHING;
END $$;

-- ── The resolver ────────────────────────────────────────────────────────────
-- A share, in a candidate and in usage_effective.shares:
--   {"p": project, "pct": percent, "src": the assignment or default it came
--    from, "b": 'assigned' | 'own-default', "act": kind of work (optional)}
-- Basis and kind of work ride each share, not the row: after a freeze one row
-- can hold an old assignment's share beside the shares of whatever wins now.
CREATE TYPE usage_candidate AS (
  tool_slot text, prec int, period daterange, basis text, source_id uuid, shares jsonb
);
CREATE TYPE usage_piece AS (
  tool text, period daterange, basis text, source_id uuid, shares jsonb
);

-- The days an active assignment to a project covers a person for a tool slot.
-- On its own this is the second tag gate (spec section 4): someone who is not a
-- member of the project may still tag a row to it on a day and tool an
-- assignment to it covers them (server/usage/tag-gate.ts). The device ingest
-- gate does not read it.
CREATE FUNCTION usage_person_assigned_days(p uuid, proj uuid, slot text) RETURNS datemultirange
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(range_agg(x.d) FILTER (WHERE NOT isempty(x.d)), '{}'::datemultirange) FROM (
    -- Intersected, never built from two ends: a member whose days lie outside
    -- the assignment's (joined after it ended, left before it starts) is an
    -- empty range, where daterange(later, earlier) would raise.
    SELECT daterange(a.from_day, a.to_day, '[]') * daterange(m.from_day, m.to_day, '[]') AS d
      FROM usage_assignment a
      JOIN usage_assignment_share s ON s.assignment_id = a.id AND s.project_id = proj
      JOIN usage_assignment_member m ON m.assignment_id = a.id AND m.teammate_id = p
     WHERE a.status = 'active'
       -- With the switch off no assignment covers anyone (file header), so the
       -- second tag gate is closed and a default's days are membership only.
       AND usage_placing()
       AND (a.tools IS NULL OR slot = ANY(a.tools))
       AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                        WHERE l.assignment_id = a.id AND l.teammate_id = p)
  ) x
$$;

-- The days a person may use a project for a tool slot: a member at the time
-- (membership is an instant range; a day counts if any of it is inside), or
-- covered by an active assignment to it that applies to the slot. A default
-- applies only on such days (spec section 3, rung 2). Slot '*' asks about
-- every tool at once, so only an all-tools assignment counts there.
CREATE FUNCTION usage_person_project_days(p uuid, proj uuid, slot text) RETURNS datemultirange
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(range_agg(x.d) FILTER (WHERE NOT isempty(x.d)), '{}'::datemultirange) FROM (
    SELECT daterange(
             CASE WHEN lower_inf(pa.effective) THEN NULL
                  ELSE (lower(pa.effective) AT TIME ZONE 'UTC')::date END,
             CASE WHEN upper_inf(pa.effective) THEN NULL
                  WHEN upper_inc(pa.effective) THEN (upper(pa.effective) AT TIME ZONE 'UTC')::date
                  ELSE ((upper(pa.effective) - interval '1 microsecond') AT TIME ZONE 'UTC')::date END,
             '[]') AS d
      FROM project_assignment pa
     WHERE pa.teammate_id = p AND pa.project_id = proj AND NOT isempty(pa.effective)
    UNION ALL
    SELECT unnest(usage_person_assigned_days(p, proj, slot))
  ) x
$$;

-- What wins, before the freeze, best first: the person's defaults (a
-- tool-specific one before the all-tools one), then active assignments they
-- have not left, a named person before any unit, a nearer unit before a
-- further one. An all-tools default is offered once per tool slot the person
-- has, because the days it may apply on can differ by tool.
-- None at all while the switch is off (file header).
CREATE FUNCTION usage_person_candidates(p uuid) RETURNS usage_candidate[]
LANGUAGE sql STABLE AS $$
  WITH asg AS (
    SELECT a.id, a.tools, m.rank,
           daterange(a.from_day, a.to_day, '[]') * daterange(m.from_day, m.to_day, '[]') AS period,
           (SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                       'p', s.project_id, 'pct', s.pct, 'src', a.id, 'b', 'assigned', 'act', a.activity))
                     ORDER BY s.pct DESC, s.project_id)
              FROM usage_assignment_share s WHERE s.assignment_id = a.id) AS shares
      FROM usage_assignment_member m
      JOIN usage_assignment a ON a.id = m.assignment_id AND a.status = 'active'
     WHERE m.teammate_id = p
       AND NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                        WHERE l.assignment_id = a.id AND l.teammate_id = p)
  ),
  tool_slots AS (
    SELECT '*'::text AS slot
    UNION
    SELECT x FROM asg CROSS JOIN LATERAL unnest(asg.tools) AS x WHERE asg.tools IS NOT NULL
  ),
  dflt AS (
    SELECT sl.slot, CASE WHEN d.tool = '*' THEN 0 ELSE -1 END AS prec, r AS period, d.id,
           (SELECT jsonb_agg(jsonb_build_object(
                       'p', s.project_id, 'pct', s.pct, 'src', d.id, 'b', 'own-default')
                     ORDER BY s.pct DESC, s.project_id)
              FROM person_default_share s WHERE s.default_id = d.id) AS shares
      FROM person_default_project d
     CROSS JOIN LATERAL (
       SELECT ts.slot FROM tool_slots ts WHERE d.tool = '*'
       UNION
       SELECT d.tool WHERE d.tool <> '*'
     ) sl
     CROSS JOIN LATERAL unnest(
       datemultirange(daterange(d.from_day, d.to_day, '[]'))
       * COALESCE((SELECT range_intersect_agg(usage_person_project_days(p, s.project_id, sl.slot))
                     FROM person_default_share s WHERE s.default_id = d.id), '{}'::datemultirange)
     ) AS r
     WHERE d.teammate_id = p
  )
  SELECT COALESCE(array_agg(q.c ORDER BY (q.c).prec, (q.c).source_id, (q.c).tool_slot, lower((q.c).period)),
                  '{}'::usage_candidate[])
    FROM (
      SELECT ROW(dflt.slot, dflt.prec, dflt.period, 'own-default', dflt.id, dflt.shares)::usage_candidate AS c
        FROM dflt
       WHERE dflt.shares IS NOT NULL
      UNION ALL
      SELECT ROW(tl.slot, 2000 - asg.rank, asg.period, 'assigned', asg.id, asg.shares)::usage_candidate AS c
        FROM asg
       CROSS JOIN LATERAL (
         SELECT '*'::text AS slot WHERE asg.tools IS NULL
         UNION ALL
         SELECT x FROM unnest(asg.tools) AS x WHERE asg.tools IS NOT NULL
       ) tl
       WHERE NOT isempty(asg.period) AND asg.shares IS NOT NULL
    ) q
   WHERE usage_placing()
$$;

-- The frozen shares of a row, with what wins now fitted into the part they
-- leave. A winner's share that IS a frozen share (same project, same source)
-- is already counted. If what is left of the winner fits the room, it keeps
-- its own percentages (an unchanged assignment re-resolves to itself); if it
-- does not, it is scaled into the room, the largest taking what rounding
-- leaves. Shares come out in one fixed order, so equal lists are equal JSON.
CREATE FUNCTION usage_fit_shares(kept jsonb, winner jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  WITH k AS (
    SELECT s, (s->>'pct')::numeric AS pct FROM jsonb_array_elements(kept) s
  ),
  room AS (
    SELECT GREATEST(100 - COALESCE(SUM(k.pct), 0), 0) AS room FROM k
  ),
  f AS (
    SELECT w AS s, (w->>'pct')::numeric AS pct,
           row_number() OVER (ORDER BY (w->>'pct')::numeric DESC, w->>'p', w->>'src') AS rn
      FROM jsonb_array_elements(winner) w
     WHERE NOT EXISTS (SELECT 1 FROM k WHERE k.s->>'p' = w->>'p' AND k.s->>'src' = w->>'src')
  ),
  tot AS (
    SELECT COALESCE(SUM(f.pct), 0) AS total FROM f
  ),
  scaled AS (
    SELECT f.s, f.rn,
           CASE WHEN tot.total <= room.room THEN f.pct
                ELSE round(f.pct * room.room / tot.total, 4) END AS pct
      FROM f CROSS JOIN tot CROSS JOIN room
  ),
  fitted AS (
    SELECT sc.s,
           CASE WHEN sc.rn = 1 AND tot.total > room.room
                THEN room.room - COALESCE((SELECT SUM(o.pct) FROM scaled o WHERE o.rn > 1), 0)
                ELSE sc.pct END AS pct
      FROM scaled sc CROSS JOIN tot CROSS JOIN room
  )
  SELECT COALESCE(jsonb_agg(x.s ORDER BY (x.s->>'pct')::numeric DESC, x.s->>'p', x.s->>'src'), '[]'::jsonb)
    FROM (
      SELECT k.s FROM k
      UNION ALL
      SELECT fitted.s || jsonb_build_object('pct', trim_scale(fitted.pct)) FROM fitted WHERE fitted.pct > 0
    ) x
$$;

-- Resolve one person. Returns NULL when nothing changed, else the days the
-- rollup must rebuild (empty when the change is only in the future).
-- Lock 3's key for a person (file header): one of 256 slots, so the number of
-- locks a transaction holds does not grow with the people it resolves.
CREATE FUNCTION usage_resolve_lock_key(p uuid) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT hashtextextended('usage_resolve:' || (hashtextextended(p::text, 0) & 255)::text, 0)
$$;

CREATE FUNCTION usage_resolve_person_days(p uuid) RETURNS daterange
LANGUAGE plpgsql AS $$
DECLARE
  today date := usage_today();
  edit_floor date := usage_edit_floor();
  cands usage_candidate[];
  c usage_candidate;
  slot text;
  base_tool text;
  acc datemultirange;
  r daterange;
  fresh usage_piece[] := '{}';
  final usage_piece[] := '{}';
  o record;
  n usage_piece;
  protected_days datemultirange;
  seg daterange;
  kept jsonb;
  fitted jsonb;
  bounds date[];
  i int;
  changed datemultirange;
  lo date;
  hi date;
BEGIN
  -- Lock S, then lock 3 (file header): two changes to one person in concurrent
  -- transactions would otherwise each compute from a stale base. Both already
  -- held when usage_resolve_people took them for the whole statement.
  PERFORM usage_switch_lock();
  PERFORM pg_advisory_xact_lock(usage_resolve_lock_key(p));

  -- 1. Precedence, per tool slot. A slot sees its own candidates and the
  --    all-tools ones; '*' sees only all-tools ones. A slot the person
  --    already has rows for is resolved again even when nothing names it any
  --    more, so that what it kept frozen is filled like every other slot.
  cands := usage_person_candidates(p);
  FOR slot IN
    SELECT '*'::text
    UNION SELECT (x).tool_slot FROM unnest(cands) x
    UNION SELECT e.tool FROM usage_effective e WHERE e.teammate_id = p
  LOOP
    acc := '{}';
    FOREACH c IN ARRAY cands LOOP
      CONTINUE WHEN NOT (c.tool_slot = slot OR c.tool_slot = '*');
      FOR r IN SELECT unnest(datemultirange(c.period) - acc) LOOP
        fresh := fresh || ROW(slot, r, c.basis, c.source_id, c.shares)::usage_piece;
      END LOOP;
      acc := acc + datemultirange(c.period);
    END LOOP;
  END LOOP;

  -- 2. The freeze, slot by slot. A slot's baseline is its own existing rows,
  --    or the all-tools rows if the slot is new (they were its answer until
  --    now: a tool with no rows of its own reads the '*' rows, 0200). For each baseline row: days below the edit floor keep the whole
  --    row; days up to an ended project's end keep that project's share, and
  --    whatever wins those days now is fitted into the rest (usage_fit_shares).
  --    Everything else comes from step 1.
  FOR slot IN
    SELECT e.tool FROM usage_effective e WHERE e.teammate_id = p
    UNION SELECT (f).tool FROM unnest(fresh) f
  LOOP
    protected_days := '{}';
    base_tool := CASE WHEN EXISTS (SELECT 1 FROM usage_effective x
                                    WHERE x.teammate_id = p AND x.tool = slot)
                      THEN slot ELSE '*' END;
    FOR o IN
      SELECT e.period, e.basis, e.source_id, e.shares
        FROM usage_effective e
       WHERE e.teammate_id = p AND e.tool = base_tool
       ORDER BY lower(e.period) NULLS FIRST
    LOOP
      -- Below the floor: the whole row.
      seg := o.period * daterange(NULL, edit_floor, '[)');
      IF NOT isempty(seg) THEN
        final := final || ROW(slot, seg, o.basis, o.source_id, o.shares)::usage_piece;
        protected_days := protected_days + datemultirange(seg);
      END IF;
      -- Ended projects' shares: cut the row at each ended project's end, so
      -- each segment keeps exactly the shares whose project had not yet ended
      -- on its days and has ended since.
      SELECT array_agg(DISTINCT q.d ORDER BY q.d) INTO bounds
        FROM (SELECT project_ended_day((s->>'p')::uuid) AS d
                FROM jsonb_array_elements(o.shares) s) q
       WHERE q.d IS NOT NULL;
      CONTINUE WHEN bounds IS NULL;
      FOR i IN 1 .. array_length(bounds, 1) LOOP
        seg := o.period
             * daterange(CASE WHEN i = 1 THEN NULL ELSE bounds[i - 1] + 1 END, bounds[i], '[]')
             * daterange(edit_floor, NULL, '[)');
        CONTINUE WHEN isempty(seg);
        SELECT COALESCE(jsonb_agg(s ORDER BY (s->>'pct')::numeric DESC, s->>'p', s->>'src'), '[]'::jsonb)
          INTO kept
          FROM jsonb_array_elements(o.shares) s
         WHERE project_ended_day((s->>'p')::uuid) >= bounds[i];
        -- Where something wins these days now, it gets the room the frozen
        -- shares leave, and the row is its row (unless they leave it nothing).
        FOREACH n IN ARRAY fresh LOOP
          CONTINUE WHEN n.tool <> slot OR NOT (n.period && seg);
          fitted := usage_fit_shares(kept, n.shares);
          IF fitted = kept THEN
            final := final || ROW(slot, n.period * seg, kept->0->>'b', (kept->0->>'src')::uuid, kept)::usage_piece;
          ELSE
            final := final || ROW(slot, n.period * seg, n.basis, n.source_id, fitted)::usage_piece;
          END IF;
        END LOOP;
        -- Days of the segment nothing wins keep only the frozen shares, under
        -- the source of the first of them.
        FOR r IN SELECT unnest(datemultirange(seg) - COALESCE(
            (SELECT range_agg((f).period) FROM unnest(fresh) f WHERE (f).tool = slot), '{}'::datemultirange))
        LOOP
          final := final || ROW(slot, r, kept->0->>'b', (kept->0->>'src')::uuid, kept)::usage_piece;
        END LOOP;
        protected_days := protected_days + datemultirange(seg);
      END LOOP;
    END LOOP;
    -- The slot's fresh pieces give way on the protected days.
    IF NOT isempty(protected_days) THEN
      fresh := ARRAY(
        SELECT ROW((f).tool, x, (f).basis, (f).source_id, (f).shares)::usage_piece
          FROM unnest(fresh) f
         CROSS JOIN LATERAL unnest(
           CASE WHEN (f).tool = slot THEN datemultirange((f).period) - protected_days
                ELSE datemultirange((f).period) END) x);
    END IF;
  END LOOP;

  -- 3. Fresh pieces never reach below the edit floor (step 2 kept what was
  --    there; days with nothing there stay "not broken down yet").
  FOREACH n IN ARRAY fresh LOOP
    seg := n.period * daterange(edit_floor, NULL, '[)');
    CONTINUE WHEN isempty(seg);
    final := final || ROW(n.tool, seg, n.basis, n.source_id, n.shares)::usage_piece;
  END LOOP;

  -- 4. One row per run of days with the same answer: neighbouring pieces that
  --    say the same thing become one, so the rows do not multiply as the floor
  --    moves on a day at a time.
  final := ARRAY(
    SELECT ROW(g.tool, x, g.basis, g.source_id, g.shares)::usage_piece
      FROM (SELECT (f).tool AS tool, (f).basis AS basis, (f).source_id AS source_id, (f).shares AS shares,
                   range_agg((f).period) AS days
              FROM unnest(final) f
             WHERE NOT isempty((f).period)
             GROUP BY (f).tool, (f).basis, (f).source_id, (f).shares) g
     CROSS JOIN LATERAL unnest(g.days) x);

  -- A tool slot that now says exactly what '*' says is not kept: a tool with
  -- no rows of its own reads the '*' rows (0200). A slot that is kept is
  -- complete: a tool with rows of its own never reads the '*' rows.
  FOR slot IN SELECT DISTINCT (f).tool FROM unnest(final) f WHERE (f).tool <> '*' LOOP
    IF NOT EXISTS (
      (SELECT (f).period, (f).basis, (f).source_id, (f).shares FROM unnest(final) f WHERE (f).tool = slot
       EXCEPT
       SELECT (f).period, (f).basis, (f).source_id, (f).shares FROM unnest(final) f WHERE (f).tool = '*')
      UNION ALL
      (SELECT (f).period, (f).basis, (f).source_id, (f).shares FROM unnest(final) f WHERE (f).tool = '*'
       EXCEPT
       SELECT (f).period, (f).basis, (f).source_id, (f).shares FROM unnest(final) f WHERE (f).tool = slot)
    ) THEN
      final := ARRAY(
        SELECT ROW((f).tool, (f).period, (f).basis, (f).source_id, (f).shares)::usage_piece
          FROM unnest(final) f WHERE (f).tool <> slot);
    END IF;
  END LOOP;

  -- No row may give away more than the whole of a day's usage.
  IF EXISTS (
    SELECT 1 FROM unnest(final) f
     WHERE (SELECT COALESCE(SUM((s->>'pct')::numeric), 0) FROM jsonb_array_elements((f).shares) s) > 100
  ) THEN
    RAISE EXCEPTION 'usage_resolve_person_days: shares above 100 percent for %', p;
  END IF;

  -- 5. The days whose answer changed, tool slot by tool slot: every day an
  --    old row covers that no new row with the same content covers, and the
  --    other way round. Rows cut differently but saying the same are no change.
  SELECT range_agg(z.d) INTO changed FROM (
    SELECT unnest(datemultirange(e.period) - COALESCE((
             SELECT range_agg((f).period) FROM unnest(final) f
              WHERE (f).tool = e.tool AND (f).basis = e.basis AND (f).source_id = e.source_id
                AND (f).shares = e.shares), '{}'::datemultirange)) AS d
      FROM usage_effective e
     WHERE e.teammate_id = p
    UNION ALL
    SELECT unnest(datemultirange((f).period) - COALESCE((
             SELECT range_agg(e.period) FROM usage_effective e
              WHERE e.teammate_id = p AND e.tool = (f).tool AND e.basis = (f).basis
                AND e.source_id = (f).source_id AND e.shares = (f).shares), '{}'::datemultirange))
      FROM unnest(final) f
  ) z;
  IF changed IS NULL OR isempty(changed) THEN
    RETURN NULL;
  END IF;

  DELETE FROM usage_effective WHERE teammate_id = p;
  INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
  SELECT p, (f).tool, (f).period, (f).basis, (f).source_id, (f).shares
    FROM unnest(final) f;

  -- Unbounded ends become the floor and today: there is no usage outside them.
  lo := GREATEST(COALESCE(lower(changed), edit_floor), edit_floor);
  hi := LEAST(COALESCE(upper(changed) - 1, today), today);
  IF lo > hi THEN
    RETURN 'empty'::daterange;
  END IF;
  RETURN daterange(lo, hi, '[]');
END $$;

-- One person, with their own rebuild request. True when something changed.
CREATE FUNCTION usage_resolve_person(p uuid, rebuild_key text, reason text) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE d daterange;
BEGIN
  d := usage_resolve_person_days(p);
  IF d IS NULL THEN RETURN false; END IF;
  IF NOT isempty(d) THEN
    PERFORM request_rollup_rebuild(rebuild_key, ARRAY[p], lower(d), upper(d) - 1, NULL, reason);
  END IF;
  RETURN true;
END $$;

-- Several people, with ONE rebuild request for those whose days changed.
-- Their slots of lock 3 are taken first, in key order, so two statements that
-- resolve overlapping people cannot each hold what the other waits for.
-- Returns how many people were resolved.
CREATE FUNCTION usage_resolve_people(people uuid[], rebuild_key text, reason text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  p uuid;
  k bigint;
  d daterange;
  moved uuid[] := '{}';
  lo date;
  hi date;
  n int := 0;
BEGIN
  PERFORM usage_switch_lock();
  FOR k IN SELECT DISTINCT usage_resolve_lock_key(x) FROM unnest(people) x WHERE x IS NOT NULL ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(k);
  END LOOP;
  FOR p IN SELECT DISTINCT x FROM unnest(people) x WHERE x IS NOT NULL ORDER BY 1 LOOP
    d := usage_resolve_person_days(p);
    CONTINUE WHEN d IS NULL;
    n := n + 1;
    CONTINUE WHEN isempty(d);
    moved := moved || p;
    lo := LEAST(COALESCE(lo, lower(d)), lower(d));
    hi := GREATEST(COALESCE(hi, upper(d) - 1), upper(d) - 1);
  END LOOP;
  IF cardinality(moved) > 0 THEN
    PERFORM request_rollup_rebuild(rebuild_key, moved, lo, hi, NULL, reason);
  END IF;
  RETURN n;
END $$;

-- Every person an assignment touches: its members, anyone whose effective
-- rows still hold a share of it, and `also` (the people an edit just removed,
-- who may be neither). One sorted pass over all of them (lock 3).
CREATE FUNCTION usage_assignment_resolve(aid uuid, reason text, also uuid[] DEFAULT '{}') RETURNS int
LANGUAGE plpgsql AS $$
DECLARE people uuid[];
BEGIN
  PERFORM usage_switch_lock();
  -- Lock 2 (file header), when the assignment names a unit: a person moving
  -- into one of its units meanwhile either sees this change or is seen by it.
  IF EXISTS (SELECT 1 FROM usage_assignment_target t
              WHERE t.assignment_id = aid AND t.org_unit_id IS NOT NULL) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('usage_unit_members', 0));
  END IF;
  SELECT array_agg(x.id) INTO people FROM (
    SELECT m.teammate_id AS id FROM usage_assignment_member m WHERE m.assignment_id = aid
    UNION
    SELECT e.teammate_id FROM usage_effective e
     WHERE e.shares @> jsonb_build_array(jsonb_build_object('src', aid))
    UNION
    SELECT a FROM unnest(also) a WHERE a IS NOT NULL
  ) x;
  RETURN usage_resolve_people(COALESCE(people, '{}'::uuid[]), 'assignment:' || aid, reason);
END $$;

-- The switch was saved with a new value (file header): everyone an active
-- assignment or a default names, and everyone who holds effective rows, is
-- resolved under the value just written. Call it in the transaction that
-- updated the switch's row, after the update: that row lock is lock S held
-- exclusively, so no other resolver runs beside this pass and it needs no
-- lock 2. One rebuild request for all of them (above 1,000 people it is a
-- request for everyone, in day chunks). Returns how many people changed.
CREATE FUNCTION usage_switch_resolve(reason text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE people uuid[];
BEGIN
  SELECT array_agg(x.id) INTO people FROM (
    SELECT e.teammate_id AS id FROM usage_effective e
    UNION
    SELECT m.teammate_id
      FROM usage_assignment_member m
      JOIN usage_assignment a ON a.id = m.assignment_id AND a.status = 'active'
    UNION
    SELECT d.teammate_id FROM person_default_project d
  ) x;
  RETURN usage_resolve_people(COALESCE(people, '{}'::uuid[]), 'preview-switch', reason);
END $$;

-- ── Placement: joiners and leavers (spec section 4, "Who it covers") ────────
-- #674 keeps no placement history, so this is the only one, and it only runs
-- forward. A move today ends the person's unit rows the day before (from the
-- units they left) and starts new ones today (for units they joined). A first
-- placement (from a holding unit such as Unplaced, or no unit) is not a move:
-- the directory is telling us where they already were, so they count from
-- the assignment's start, as the people found when it was saved did.
-- The member rows only; the caller resolves the person.
CREATE FUNCTION usage_assignment_replace_person(p uuid, first_placement boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  today date := usage_today();
  pu org_unit%ROWTYPE;
BEGIN
  SELECT u.* INTO pu FROM teammate t JOIN org_unit u ON u.id = t.org_unit_id
   WHERE t.id = p AND NOT t.provisional;

  -- Leavers: open unit rows whose unit no longer contains the person.
  DELETE FROM usage_assignment_member m
   USING org_unit vu
   WHERE m.teammate_id = p AND m.via_unit_id = vu.id
     AND (m.to_day IS NULL OR m.to_day >= today)
     AND m.from_day >= today
     AND (pu.id IS NULL OR NOT (pu.path <@ vu.path AND pu.region_id = vu.region_id));
  UPDATE usage_assignment_member m SET to_day = today - 1
    FROM org_unit vu
   WHERE m.teammate_id = p AND m.via_unit_id = vu.id
     AND (m.to_day IS NULL OR m.to_day >= today)
     AND m.from_day < today
     AND (pu.id IS NULL OR NOT (pu.path <@ vu.path AND pu.region_id = vu.region_id));

  -- Joiners: unit targets of assignments still running that now contain the
  -- person. One that ended before today has no day left to give them.
  IF pu.id IS NOT NULL THEN
    INSERT INTO usage_assignment_member (assignment_id, teammate_id, via_unit_id, rank, from_day, to_day)
    SELECT t.assignment_id, p, t.org_unit_id, nlevel(vu.path),
           CASE WHEN first_placement THEN '-infinity'::date ELSE today END, NULL
      FROM usage_assignment_target t
      JOIN usage_assignment a ON a.id = t.assignment_id AND a.status IN ('waiting', 'active')
                             AND a.replaces_id IS NULL
                             AND (a.to_day IS NULL OR a.to_day >= today)
      JOIN org_unit vu ON vu.id = t.org_unit_id
     WHERE pu.path <@ vu.path AND pu.region_id = vu.region_id
       AND NOT EXISTS (
         SELECT 1 FROM usage_assignment_member m
          WHERE m.assignment_id = t.assignment_id AND m.teammate_id = p
            AND m.via_unit_id = t.org_unit_id
            AND (m.to_day IS NULL OR m.to_day >= today))
    ON CONFLICT DO NOTHING;
  END IF;
END $$;

-- Once per statement: the people it placed are re-placed in id order, then
-- resolved together (usage_resolve_people takes lock 3 for all of them).
CREATE FUNCTION usage_teammate_placed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  people uuid[] := '{}';
BEGIN
  -- Most teammate writes place nobody: leave before taking any lock.
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM new_t n WHERE NOT n.provisional) THEN RETURN NULL; END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM new_t n JOIN old_t o ON o.id = n.id
     WHERE NOT n.provisional
       AND (o.org_unit_id IS DISTINCT FROM n.org_unit_id OR o.provisional IS DISTINCT FROM n.provisional)
  ) THEN
    RETURN NULL;
  END IF;
  -- Lock S, then lock 2 (file header), BEFORE looking for unit targets: an
  -- assignment being saved right now holds it, and the check below then sees it.
  PERFORM usage_switch_lock();
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('usage_unit_members', 0));
  -- Nothing to do while no assignment targets a unit.
  IF NOT EXISTS (SELECT 1 FROM usage_assignment_target WHERE org_unit_id IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT n.id FROM new_t n WHERE NOT n.provisional ORDER BY n.id LOOP
      PERFORM usage_assignment_replace_person(r.id, true);
      people := people || r.id;
    END LOOP;
  ELSE
    FOR r IN
      SELECT n.id,
             (o.provisional
              OR o.org_unit_id IS NULL
              OR EXISTS (SELECT 1 FROM org_unit u WHERE u.id = o.org_unit_id AND u.unit_type = 'holding')) AS first_placement
        FROM new_t n JOIN old_t o ON o.id = n.id
       WHERE NOT n.provisional
         AND (o.org_unit_id IS DISTINCT FROM n.org_unit_id OR o.provisional IS DISTINCT FROM n.provisional)
       ORDER BY n.id
    LOOP
      PERFORM usage_assignment_replace_person(r.id, r.first_placement);
      people := people || r.id;
    END LOOP;
  END IF;
  -- One shared request for placement changes: a directory read that moves
  -- thousands of people asks once, not thousands of times.
  PERFORM usage_resolve_people(people, 'placement', 'placement changed');
  RETURN NULL;
END $$;
-- Transition tables allow neither a column list nor two events on one trigger,
-- so the function itself looks for a changed placement.
CREATE TRIGGER usage_teammate_placed_upd AFTER UPDATE ON teammate
  REFERENCING OLD TABLE AS old_t NEW TABLE AS new_t
  FOR EACH STATEMENT EXECUTE FUNCTION usage_teammate_placed();
CREATE TRIGGER usage_teammate_placed_ins AFTER INSERT ON teammate
  REFERENCING NEW TABLE AS new_t
  FOR EACH STATEMENT EXECUTE FUNCTION usage_teammate_placed();

-- A unit moved under a new parent: everyone beneath it is re-placed (some
-- leave units they are no longer under, some join new ones). Once per
-- statement: a move rewrites the path of every unit beneath the moved one in
-- one UPDATE, and each person is re-placed once, not once per unit above them.
-- A rename changes paths too but nobody's place, and does nothing here.
CREATE FUNCTION usage_org_unit_moved() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  today date := usage_today();
  people uuid[];
  p uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM old_t o JOIN new_t n ON n.id = o.id WHERE o.path IS DISTINCT FROM n.path) THEN
    RETURN NULL;
  END IF;
  PERFORM usage_switch_lock();
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('usage_unit_members', 0));
  IF NOT EXISTS (SELECT 1 FROM usage_assignment_target WHERE org_unit_id IS NOT NULL) THEN
    RETURN NULL;
  END IF;

  -- A unit whose depth changed: its open member rows end yesterday at the old
  -- depth and start again today at the new one. Precedence between two units
  -- is their depth, so past days keep the precedence they had (a
  -- reorganisation never rewrites a past month).
  WITH ch AS (
    SELECT n.id, nlevel(n.path) AS depth
      FROM new_t n JOIN old_t o ON o.id = n.id
     WHERE nlevel(o.path) <> nlevel(n.path)
  ),
  running AS (
    -- Only assignments with a day still to come: one that ended, or was
    -- declined, lapsed or deleted, keeps its rows as they were.
    SELECT a.id FROM usage_assignment a
     WHERE a.status IN ('waiting', 'active') AND (a.to_day IS NULL OR a.to_day >= today)
  ),
  restarted AS (
    UPDATE usage_assignment_member m SET rank = ch.depth
      FROM ch
     WHERE m.via_unit_id = ch.id AND m.rank <> ch.depth
       AND m.assignment_id IN (SELECT id FROM running)
       AND m.from_day >= today AND (m.to_day IS NULL OR m.to_day >= today)
    RETURNING 1
  ),
  closed AS (
    UPDATE usage_assignment_member m SET to_day = today - 1
      FROM ch
     WHERE m.via_unit_id = ch.id AND m.rank <> ch.depth
       AND m.assignment_id IN (SELECT id FROM running)
       AND m.from_day < today AND (m.to_day IS NULL OR m.to_day >= today)
    RETURNING m.assignment_id, m.teammate_id, m.via_unit_id, ch.depth
  )
  INSERT INTO usage_assignment_member (assignment_id, teammate_id, via_unit_id, rank, from_day, to_day)
  SELECT c.assignment_id, c.teammate_id, c.via_unit_id, c.depth, today, NULL FROM closed c
  ON CONFLICT DO NOTHING;

  -- The units whose parent changed (found by path, before and after: the
  -- parent of 'a.b.c' is the unit at 'a.b'), and everyone at or beneath them.
  WITH ch AS (
    SELECT n.id, n.region_id, o.path AS old_path, n.path AS new_path
      FROM new_t n JOIN old_t o ON o.id = n.id
     WHERE o.path IS DISTINCT FROM n.path
  ),
  prior AS (
    SELECT u.id, u.region_id, COALESCE(ch.old_path, u.path) AS path
      FROM org_unit u LEFT JOIN ch ON ch.id = u.id
  ),
  moved AS (
    SELECT ch.region_id, ch.new_path
      FROM ch
     WHERE (SELECT b.id FROM prior b
             WHERE b.region_id = ch.region_id AND nlevel(ch.old_path) > 1
               AND b.path = subpath(ch.old_path, 0, nlevel(ch.old_path) - 1)
             ORDER BY b.id LIMIT 1)
           IS DISTINCT FROM
           (SELECT u.id FROM org_unit u
             WHERE u.region_id = ch.region_id AND nlevel(ch.new_path) > 1
               AND u.path = subpath(ch.new_path, 0, nlevel(ch.new_path) - 1)
             ORDER BY u.id LIMIT 1)
  )
  SELECT array_agg(t.id ORDER BY t.id) INTO people
    FROM teammate t
    JOIN org_unit u ON u.id = t.org_unit_id
   WHERE NOT t.provisional
     AND EXISTS (SELECT 1 FROM moved mv WHERE u.region_id = mv.region_id AND u.path <@ mv.new_path);
  IF people IS NULL THEN
    RETURN NULL;
  END IF;

  FOREACH p IN ARRAY people LOOP
    PERFORM usage_assignment_replace_person(p, false);
  END LOOP;
  PERFORM usage_resolve_people(people, 'unit-move', 'unit moved');
  RETURN NULL;
END $$;
CREATE TRIGGER usage_org_unit_moved AFTER UPDATE ON org_unit
  REFERENCING OLD TABLE AS old_t NEW TABLE AS new_t
  FOR EACH STATEMENT EXECUTE FUNCTION usage_org_unit_moved();

-- Membership decides where a default may apply. An UPDATE that hands a
-- membership to someone else changes it for both people. Once per statement,
-- the people it touched in the order of their lock 3 slots (file header).
CREATE FUNCTION usage_membership_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  people uuid[];
  p uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT n.teammate_id) INTO people FROM new_t n;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT o.teammate_id) INTO people FROM old_t o;
  ELSE
    SELECT array_agg(DISTINCT x.id) INTO people
      FROM (SELECT o.teammate_id AS id FROM old_t o UNION SELECT n.teammate_id FROM new_t n) x;
  END IF;
  FOR p IN
    SELECT x FROM (SELECT DISTINCT x FROM unnest(people) x) u
     WHERE EXISTS (SELECT 1 FROM person_default_project d WHERE d.teammate_id = x)
     ORDER BY usage_resolve_lock_key(x), x
  LOOP
    PERFORM usage_resolve_person(p, 'membership:' || p, 'membership changed');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER usage_membership_ins AFTER INSERT ON project_assignment
  REFERENCING NEW TABLE AS new_t
  FOR EACH STATEMENT EXECUTE FUNCTION usage_membership_changed();
CREATE TRIGGER usage_membership_upd AFTER UPDATE ON project_assignment
  REFERENCING OLD TABLE AS old_t NEW TABLE AS new_t
  FOR EACH STATEMENT EXECUTE FUNCTION usage_membership_changed();
CREATE TRIGGER usage_membership_del AFTER DELETE ON project_assignment
  REFERENCING OLD TABLE AS old_t
  FOR EACH STATEMENT EXECUTE FUNCTION usage_membership_changed();

-- A project's end moved: the resolved view reads the current end, so the
-- rollup must rebuild the days between the old and new end for everyone whose
-- effective rows name it. (The freeze needs nothing: it reads the end when
-- the next change is written.)
CREATE FUNCTION usage_project_end_moved() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lo date := LEAST(COALESCE((OLD.end_date AT TIME ZONE 'UTC')::date, usage_today()),
                   COALESCE((NEW.end_date AT TIME ZONE 'UTC')::date, usage_today()));
  people uuid[];
BEGIN
  SELECT array_agg(DISTINCT e.teammate_id) INTO people
    FROM usage_effective e
   WHERE e.shares @> jsonb_build_array(jsonb_build_object('p', NEW.id));
  IF people IS NOT NULL AND lo <= usage_today() THEN
    PERFORM request_rollup_rebuild('project-end:' || NEW.id, people,
                                   GREATEST(lo, usage_edit_floor()), usage_today(), NULL,
                                   'project end moved');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER usage_project_end_moved AFTER UPDATE OF end_date ON project
  FOR EACH ROW WHEN (OLD.end_date IS DISTINCT FROM NEW.end_date)
  EXECUTE FUNCTION usage_project_end_moved();
CREATE INDEX usage_effective_shares_idx ON usage_effective USING gin (shares jsonb_path_ops);
