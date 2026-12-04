-- The alert module (issue 693; plan docs/design/ideas/quiet-alerts/build-plan.md §2).
--
-- Conditions (true until dealt with) and notices (sent once, about one person), and the
-- deliveries that put them in a person's inbox. Page counts are read from open conditions,
-- never from inbox rows.
--
-- SECURITY. These tables hold who is over budget, whose device is behind, whose flag was
-- escalated. They have row-level security ON and NO policy for the request role, so a request
-- session reads and writes them only through the SECURITY DEFINER functions below, which take
-- the viewer from `app.user_teammate_id` (never a parameter) and compute recipients themselves
-- (never from the caller). Workers connect as the owner and call the same functions.
--
-- The one-live-item-per-kind index on inbox_item is NOT here: today's data has many live items
-- per person and kind, and the old producers still write them until they move onto the module.
-- It lands with the upgrade migration, after the old items are collapsed.

CREATE TABLE alert_condition (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL,
  -- What the condition is about, stable across runs: 'project:<uuid>', 'instance:<uuid>',
  -- 'sync-conflict:<uuid>', 'teammate-week:<uuid>:<YYYY-MM-DD>', 'deployment', ...
  -- A period kind carries its period in the key, so a new period is a new episode.
  subject_key   text NOT NULL,
  -- ON DELETE CASCADE throughout: a deleted project, unit, region or person takes its
  -- conditions with it (the admin project delete removes the project's inbox items too).
  region_id     uuid REFERENCES region(id) ON DELETE CASCADE,
  project_id    uuid REFERENCES project(id) ON DELETE CASCADE,
  org_unit_id   uuid REFERENCES org_unit(id) ON DELETE CASCADE,
  -- The person an about-you condition is about; for an escalated flag, the flag's person
  -- (the admin list groups by person).
  teammate_id   uuid REFERENCES teammate(id) ON DELETE CASCADE,
  facts         jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- clock_timestamp(), not now(): now() is the TRANSACTION's start, so a request transaction
  -- that began before a worker's run but reported after it would look older than the run and
  -- be cleared by it (review, 18 Nov).
  opened_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  cleared_at    timestamptz
);
-- One open EPISODE per thing. A thing that clears and comes back is a new row; "came and went
-- 30 times this week" is a count of rows for (kind, subject_key) opened in the week.
CREATE UNIQUE INDEX alert_condition_open ON alert_condition (kind, subject_key) WHERE cleared_at IS NULL;
CREATE INDEX alert_condition_open_project ON alert_condition (kind, project_id) WHERE cleared_at IS NULL;
CREATE INDEX alert_condition_open_region ON alert_condition (kind, region_id) WHERE cleared_at IS NULL;
CREATE INDEX alert_condition_open_teammate ON alert_condition (teammate_id) WHERE cleared_at IS NULL;
CREATE INDEX alert_condition_history ON alert_condition (kind, subject_key, opened_at);

CREATE TABLE alert_notice (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL,
  subject_key  text NOT NULL,
  teammate_id  uuid NOT NULL REFERENCES teammate(id) ON DELETE CASCADE,
  facts        jsonb NOT NULL DEFAULT '{}'::jsonb,
  sent_at      timestamptz NOT NULL DEFAULT now(),
  read_at      timestamptz,
  -- Leaves the inbox a week after it is read, or 30 days after it was sent if never read
  -- (PO, 18 Nov 2026). Moved to read_at + 7 days when the person reads the item.
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '30 days',
  gone_at      timestamptz
);
-- "Sending the same thing to the same person again while their notice is unread does not make
-- a second item" (PO Q2): one live notice per (kind, person, thing).
CREATE UNIQUE INDEX alert_notice_live ON alert_notice (kind, teammate_id, subject_key) WHERE gone_at IS NULL;
CREATE INDEX alert_notice_expiry ON alert_notice (expires_at) WHERE gone_at IS NULL;

CREATE TABLE alert_delivery (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inbox_item_id       uuid NOT NULL REFERENCES inbox_item(id) ON DELETE CASCADE,
  alert_condition_id  uuid REFERENCES alert_condition(id) ON DELETE CASCADE,
  alert_notice_id     uuid REFERENCES alert_notice(id) ON DELETE CASCADE,
  added_at            timestamptz NOT NULL DEFAULT now(),
  -- The subject was dealt with (or the notice expired): its line leaves the item.
  removed_at          timestamptz,
  CONSTRAINT alert_delivery_one_source CHECK (num_nonnulls(alert_condition_id, alert_notice_id) = 1)
);
CREATE UNIQUE INDEX alert_delivery_condition ON alert_delivery (inbox_item_id, alert_condition_id) WHERE alert_condition_id IS NOT NULL;
CREATE UNIQUE INDEX alert_delivery_notice ON alert_delivery (inbox_item_id, alert_notice_id) WHERE alert_notice_id IS NOT NULL;
CREATE INDEX alert_delivery_by_condition ON alert_delivery (alert_condition_id) WHERE alert_condition_id IS NOT NULL;
CREATE INDEX alert_delivery_by_notice ON alert_delivery (alert_notice_id) WHERE alert_notice_id IS NOT NULL;

-- The personal subscription question was kept to one per person, tool and month by a unique
-- index on inbox_item (mig 0109). The module keeps it once per episode instead, and an item's
-- body now lists several questions, so the index would refuse a legitimate second item.
DROP INDEX IF EXISTS inbox_personal_subscription_prompt_month_unique;

ALTER TABLE alert_condition ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_notice ENABLE ROW LEVEL SECURITY;
ALTER TABLE alert_delivery ENABLE ROW LEVEL SECURITY;
-- Deny every non-owner role, explicitly (the RLS drift guard wants a policy on every RLS table,
-- and a written USING (false) says the intent). Reads and writes go through the SECURITY
-- DEFINER functions below, which run as the owner: so these tables must NEVER be put under
-- FORCE ROW LEVEL SECURITY, or the functions would be denied too.
CREATE POLICY alert_condition_definer_only ON alert_condition USING (false) WITH CHECK (false);
CREATE POLICY alert_notice_definer_only ON alert_notice USING (false) WITH CHECK (false);
CREATE POLICY alert_delivery_definer_only ON alert_delivery USING (false) WITH CHECK (false);

-- ─── who a condition or notice is for (inbox kinds) ─────────────────────────
-- One arm per audience in server/alerts/kinds.ts ALERT_AUDIENCES that reaches an inbox.
-- (Page audiences are counted, not delivered: see alert_counts_for.) Only people who have
-- signed in get inbox items (rule P2, mig 0180).
CREATE OR REPLACE FUNCTION alert_audience_ids(p_audience text, p_teammate uuid, p_project uuid)
RETURNS SETOF uuid
-- plpgsql, one branch per audience: a LANGUAGE sql function is planned again on every call, and
-- planning the project-people branch (v_complete_usage over the partitioned lanes) on each
-- delivery of an about-you kind made a day of usage-rising checks at 14,000 people take minutes
-- (volume gate, 18 Nov). Here each branch's plan is cached for the session, and only the branch
-- an audience uses is ever planned.
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_audience = 'self' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE t.id = p_teammate AND t.is_active AND t.signed_in_at IS NOT NULL;
  ELSIF p_audience = 'project-people' THEN
    RETURN QUERY
      SELECT t.id FROM public.teammate t
       WHERE t.is_active AND t.signed_in_at IS NOT NULL
         AND t.id IN (
           SELECT pa.teammate_id FROM public.project_assignment pa
            WHERE pa.project_id = p_project AND pa.role = 'manager' AND pa.effective @> now()
           UNION
           -- v_complete_usage, not attribution_record: a Copilot-only contributor has no
           -- attribution_record rows and must still be told their project ends.
           SELECT u.teammate_id FROM public.v_complete_usage u
            WHERE u.project_id = p_project
              AND u.ts_event >= date_trunc('month', (now() AT TIME ZONE 'UTC') - interval '1 month') AT TIME ZONE 'UTC');
  END IF;
  -- Page audiences reach no inbox: nothing.
END
$$;

-- ─── the inbox output ───────────────────────────────────────────────────────
-- Rebuild one inbox item's title and lines from its live deliveries; close it when none is
-- left. The title for several lines is the kind's plural (`p_title_many`, '{n}' replaced).
CREATE OR REPLACE FUNCTION alert_inbox_refresh(p_item uuid, p_title_many text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_body jsonb;
  v_subject text;
  v_rel_kind text;
  v_rel_id uuid;
  v_legacy jsonb;
  v_lines jsonb;
  v_n int;
  v_delivered int;
BEGIN
  SELECT i.body, i.subject, i.related_entity_kind, i.related_entity_id
    INTO v_body, v_subject, v_rel_kind, v_rel_id
    FROM public.inbox_item i WHERE i.id = p_item;
  -- LEGACY LINES (issue 693 step 5, review): an item written before the module (no `module` in
  -- its body), or one the upgrade collapsed several old items into (`legacy_lines`), says things
  -- no condition stands behind. They stay as lines of their own, first, until the person closes
  -- the item: a new delivery must never wipe what the item already told them.
  v_legacy := CASE
    WHEN v_body ? 'legacy_lines' THEN v_body->'legacy_lines'
    WHEN v_body IS NULL OR NOT (v_body ? 'module') THEN jsonb_build_array(jsonb_build_object(
      'legacyItemId', p_item,
      'facts', COALESCE(v_body, '{}'::jsonb)
               || jsonb_build_object('line', v_subject, 'relatedEntityKind', v_rel_kind, 'relatedEntityId', v_rel_id)))
    ELSE '[]'::jsonb
  END;
  SELECT COALESCE(jsonb_agg(line ORDER BY added_at), '[]'::jsonb), COUNT(*)
    INTO v_lines, v_delivered
    FROM (
      SELECT d.added_at,
             jsonb_build_object(
               'conditionId', d.alert_condition_id,
               'noticeId', d.alert_notice_id,
               'facts', COALESCE(c.facts, n.facts)
             ) AS line
        FROM public.alert_delivery d
        LEFT JOIN public.alert_condition c ON c.id = d.alert_condition_id
        LEFT JOIN public.alert_notice n ON n.id = d.alert_notice_id
       WHERE d.inbox_item_id = p_item AND d.removed_at IS NULL
    ) l;
  v_lines := v_legacy || v_lines;
  v_n := jsonb_array_length(v_lines);
  IF v_n = 0 THEN
    -- Every subject dealt with: the item leaves with its last line. 'resolved' by the system
    -- (ack_by NULL), so the person's own "done" stays distinguishable in the audit.
    UPDATE public.inbox_item
       SET ack_state = 'resolved', ack_at = now(),
           body = jsonb_set(body, '{lines}', v_lines)
     WHERE id = p_item AND ack_state IN ('unread', 'read', 'acknowledged');
    RETURN;
  END IF;
  -- One line: the body IS that line's facts (plus `lines`), so the inbox drawer of each kind
  -- reads the same fields it always has, and the item links to its one subject. Several lines:
  -- the drawer lists `lines`, each with its own link, and the item names no single subject.
  UPDATE public.inbox_item
     SET body = CASE WHEN v_n = 1 THEN COALESCE(v_lines->0->'facts', '{}'::jsonb) ELSE '{}'::jsonb END
                || jsonb_build_object('module', true, 'lines', v_lines, 'legacy_lines', v_legacy),
         subject = CASE WHEN v_n = 1 THEN COALESCE(v_lines->0->'facts'->>'line', subject)
                        ELSE replace(p_title_many, '{n}', v_n::text) END,
         related_entity_kind = CASE WHEN v_n = 1 THEN v_lines->0->'facts'->>'relatedEntityKind' END,
         related_entity_id = CASE WHEN v_n = 1 THEN (v_lines->0->'facts'->>'relatedEntityId')::uuid END
   WHERE id = p_item;
END
$$;

-- Put a condition (or a notice) in each recipient's one live item of its kind. A recipient who
-- already had THIS episode delivered (and may have closed the item) is not given it again: a
-- closed item holds for the episode, which for a period kind is the period (spec Q2). A new
-- subject joining an item already read makes it unread (PO, 18 Nov).
CREATE OR REPLACE FUNCTION alert_deliver(
  p_kind text, p_severity text, p_audience text, p_title_many text,
  p_condition uuid, p_notice uuid, p_teammate uuid, p_project uuid
)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r uuid;
  v_item uuid;
  v_added int := 0;
  v_line text;
BEGIN
  SELECT COALESCE(c.facts, n.facts)->>'line' INTO v_line
    FROM (SELECT 1) one
    LEFT JOIN public.alert_condition c ON c.id = p_condition
    LEFT JOIN public.alert_notice n ON n.id = p_notice;
  FOR r IN SELECT public.alert_audience_ids(p_audience, p_teammate, p_project) LOOP
    -- One live item per (person, kind). Locked BEFORE the check below, so two writers cannot
    -- both find it undelivered and both create a line (review, 18 Nov).
    PERFORM pg_advisory_xact_lock(hashtextextended('alert-inbox:' || r::text || ':' || p_kind, 0));
    -- Already delivered to this person, in any item, live or closed: nothing to do.
    IF EXISTS (
      SELECT 1 FROM public.alert_delivery d JOIN public.inbox_item i ON i.id = d.inbox_item_id
       WHERE i.recipient_teammate_id = r
         AND (d.alert_condition_id = p_condition OR d.alert_notice_id = p_notice)
    ) THEN
      CONTINUE;
    END IF;
    SELECT i.id INTO v_item FROM public.inbox_item i
     WHERE i.recipient_teammate_id = r AND i.category = p_kind
       AND i.ack_state IN ('unread', 'read', 'acknowledged')
     ORDER BY i.created_at DESC LIMIT 1;
    IF v_item IS NULL THEN
      INSERT INTO public.inbox_item (recipient_teammate_id, category, severity, subject, body)
      VALUES (r, p_kind, p_severity, COALESCE(v_line, p_kind), jsonb_build_object('module', true, 'lines', '[]'::jsonb))
      RETURNING id INTO v_item;
    ELSE
      UPDATE public.inbox_item SET ack_state = 'unread', ack_at = NULL
       WHERE id = v_item AND ack_state <> 'unread';
    END IF;
    INSERT INTO public.alert_delivery (inbox_item_id, alert_condition_id, alert_notice_id)
    VALUES (v_item, p_condition, p_notice);
    PERFORM public.alert_inbox_refresh(v_item, p_title_many);
    v_added := v_added + 1;
  END LOOP;
  -- Someone no longer in the audience (a manager whose assignment ended, a contributor whose
  -- usage aged out) loses the line: the audience is recomputed on every report (review, 18 Nov).
  IF p_condition IS NOT NULL THEN
    FOR v_item IN
      UPDATE public.alert_delivery d SET removed_at = now()
        FROM public.inbox_item i
       WHERE i.id = d.inbox_item_id AND d.alert_condition_id = p_condition AND d.removed_at IS NULL
         AND i.recipient_teammate_id NOT IN (SELECT public.alert_audience_ids(p_audience, p_teammate, p_project))
      RETURNING d.inbox_item_id
    LOOP
      PERFORM public.alert_inbox_refresh(v_item, p_title_many);
    END LOOP;
  END IF;
  -- A refreshed condition's facts changed ("ends in 3 days", then 2): re-render every live item
  -- that already lists it, for the recipients skipped above too.
  PERFORM public.alert_inbox_refresh(d.inbox_item_id, p_title_many)
     FROM public.alert_delivery d
    WHERE d.removed_at IS NULL
      AND (d.alert_condition_id = p_condition OR d.alert_notice_id = p_notice);
  RETURN v_added;
END
$$;

-- Take a dealt-with condition (or an expired notice) out of every item it is in.
CREATE OR REPLACE FUNCTION alert_undeliver(p_condition uuid, p_notice uuid, p_title_many text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_item uuid;
BEGIN
  FOR v_item IN
    UPDATE public.alert_delivery d SET removed_at = now()
     WHERE d.removed_at IS NULL
       AND (d.alert_condition_id = p_condition OR d.alert_notice_id = p_notice)
    RETURNING d.inbox_item_id
  LOOP
    PERFORM public.alert_inbox_refresh(v_item, p_title_many);
  END LOOP;
END
$$;

-- ─── conditions ─────────────────────────────────────────────────────────────
-- Open (or refresh) the one open episode of a thing. Returns the episode and whether it is new.
CREATE OR REPLACE FUNCTION alert_report(
  p_kind text, p_subject text, p_region uuid, p_project uuid, p_org_unit uuid, p_teammate uuid, p_facts jsonb,
  -- Merge into the open episode's facts instead of replacing them, for a kind whose updates add
  -- to what it said (ops-alert: a reminder's time, a count from an earlier evaluation).
  p_merge boolean DEFAULT false
)
RETURNS TABLE (id uuid, opened boolean)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.alert_condition AS c (kind, subject_key, region_id, project_id, org_unit_id, teammate_id, facts)
  VALUES (p_kind, p_subject, p_region, p_project, p_org_unit, p_teammate, COALESCE(p_facts, '{}'::jsonb))
  ON CONFLICT (kind, subject_key) WHERE cleared_at IS NULL
  DO UPDATE SET last_seen_at = clock_timestamp(),
                facts = CASE WHEN p_merge THEN c.facts || EXCLUDED.facts ELSE EXCLUDED.facts END,
                region_id = EXCLUDED.region_id, project_id = EXCLUDED.project_id,
                org_unit_id = EXCLUDED.org_unit_id, teammate_id = EXCLUDED.teammate_id
  RETURNING c.id, (xmax = 0) AS opened
$$;

-- Clear one thing's open episode (a record-backed kind: the request was decided).
CREATE OR REPLACE FUNCTION alert_clear(p_kind text, p_subject text)
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.alert_condition SET cleared_at = clock_timestamp()
   WHERE kind = p_kind AND subject_key = p_subject AND cleared_at IS NULL
  RETURNING id
$$;

-- Clear every open episode of a kind the worker did not see in this run. Bounded by the run's
-- start: an episode a newer run or a request transaction reported after this run began has a
-- later last_seen_at and is left alone (review H3). `p_prefix` narrows to part of a kind (one
-- organisation's months) when a worker sees only that part.
CREATE OR REPLACE FUNCTION alert_clear_unseen(p_kind text, p_run_started timestamptz, p_prefix text)
RETURNS SETOF uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.alert_condition SET cleared_at = clock_timestamp()
   WHERE kind = p_kind AND cleared_at IS NULL AND last_seen_at < p_run_started
     AND (p_prefix IS NULL OR starts_with(subject_key, p_prefix))
  RETURNING id
$$;

-- Clear every open condition about one project, because the project is being deleted (admin
-- project delete). The rows would cascade away with the project; clearing them first lets the
-- engine take their lines out of the inbox items that list them (review, 19 Nov: a several-line
-- item names no project of its own, so deleting items by project could not reach it).
CREATE OR REPLACE FUNCTION alert_clear_project(p_project uuid)
RETURNS TABLE (id uuid, kind text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.alert_condition SET cleared_at = clock_timestamp()
   WHERE project_id = p_project AND cleared_at IS NULL
  RETURNING id, kind
$$;

-- Notices past their stay leave the inbox (the alert-mail worker's upkeep, every run). Returns
-- each with its kind, for the engine to take its line out of the items that list it. A definer
-- function, so the worker lane can run it once the app connects as the non-owner role.
CREATE OR REPLACE FUNCTION alert_expire_notices(p_now timestamptz)
RETURNS TABLE (id uuid, kind text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.alert_notice SET gone_at = p_now
   WHERE gone_at IS NULL AND expires_at <= p_now
  RETURNING id, kind
$$;

-- Retention (plan §2.2): episodes cleared, and notices gone, more than 90 days ago are deleted
-- (the week view needs 7 days; 90 keeps a quarter for support). Bounded per call, so one run
-- never holds a long transaction; returns how many went.
CREATE OR REPLACE FUNCTION alert_sweep(p_before timestamptz, p_limit int)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_c int;
  v_n int;
BEGIN
  DELETE FROM public.alert_condition
   WHERE id IN (SELECT c.id FROM public.alert_condition c
                 WHERE c.cleared_at IS NOT NULL AND c.cleared_at < p_before LIMIT p_limit);
  GET DIAGNOSTICS v_c = ROW_COUNT;
  DELETE FROM public.alert_notice
   WHERE id IN (SELECT n.id FROM public.alert_notice n
                 WHERE n.gone_at IS NOT NULL AND n.gone_at < p_before LIMIT p_limit);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_c + v_n;
END
$$;

-- ─── notices ────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION alert_notify(p_kind text, p_subject text, p_teammate uuid, p_facts jsonb)
RETURNS TABLE (id uuid, created boolean)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.alert_notice AS n (kind, subject_key, teammate_id, facts)
  VALUES (p_kind, p_subject, p_teammate, COALESCE(p_facts, '{}'::jsonb))
  ON CONFLICT (kind, teammate_id, subject_key) WHERE gone_at IS NULL
  DO UPDATE SET facts = EXCLUDED.facts
  RETURNING n.id, (xmax = 0) AS created
$$;

-- The person read items: their notices now leave a week after this (PO, 18 Nov 2026). Only
-- the caller's own item (the viewer comes from the session, never a parameter).
CREATE OR REPLACE FUNCTION alert_mark_read(p_items uuid[])
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.alert_notice n
     SET read_at = COALESCE(n.read_at, now()),
         -- A week from the FIRST read, whenever that is: a notice first read on day 29 stays
         -- until day 36, not day 30 (review, 18 Nov). Reading it again moves nothing.
         expires_at = COALESCE(n.read_at, now()) + interval '7 days'
    FROM public.alert_delivery d
    JOIN public.inbox_item i ON i.id = d.inbox_item_id
   WHERE d.alert_notice_id = n.id AND d.inbox_item_id = ANY(p_items)
     AND i.recipient_teammate_id::text = current_setting('app.user_teammate_id', true)
$$;

-- ─── counts and lists: what needs this viewer now ───────────────────────────
-- The viewer is the session's teammate (never a parameter). `p_kinds` is the page kinds'
-- declaration (server/alerts/kinds.ts) as rows: kind, audience, menu, owner menu, admin menu,
-- count by. ONE function decides which conditions a viewer sees on which menu entry; the counts
-- and the lists both read it, so a count can never disagree with its list.
--
-- `p_since` NULL: open conditions only (the counts). A time: also episodes opened since then,
-- open or cleared, so a list can say "came and went 30 times this week" and "healthy now"
-- (spec §6, plan §2.3). Visibility is decided the same way for both.
CREATE OR REPLACE FUNCTION alert_visible_for(p_kinds jsonb, p_since timestamptz)
RETURNS TABLE (menu text, condition_id uuid, kind text, subject_key text, thing text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH me AS (
    SELECT t.id, t.role, t.region_id FROM public.teammate t
     WHERE t.id::text = current_setting('app.user_teammate_id', true) AND t.is_active
  ), k AS (
    SELECT x->>'kind' AS kind, x->>'audience' AS audience, x->>'menu' AS menu,
           x->>'ownerMenu' AS owner_menu, x->>'adminMenu' AS admin_menu,
           COALESCE(x->>'countBy', 'subject') AS count_by
      FROM jsonb_array_elements(p_kinds) x
  ), cand AS (
    SELECT c.id, c.kind, c.subject_key, c.region_id, c.project_id, c.teammate_id,
           k.audience, k.menu, k.owner_menu, k.admin_menu, k.count_by
      FROM public.alert_condition c JOIN k ON k.kind = c.kind
     WHERE c.cleared_at IS NULL OR (p_since IS NOT NULL AND c.opened_at >= p_since)
  ), seen AS (
    SELECT o.menu, o.id, o.kind, o.subject_key, o.count_by, o.teammate_id
      FROM cand o, me
     WHERE
       -- platform admins: every region, every admin kind
       (me.role = 'platform-admin' AND o.audience IN ('region-admins', 'platform-admins'))
       -- region admins: their region
       OR (me.role = 'admin' AND o.audience = 'region-admins' AND o.region_id = me.region_id)
       -- project managers
       OR (o.audience IN ('project-managers-owners', 'project-managers-else-region-admins')
           AND EXISTS (SELECT 1 FROM public.project_assignment pa
                        WHERE pa.project_id = o.project_id AND pa.teammate_id = me.id
                          AND pa.role = 'manager' AND pa.effective @> now()))
    UNION ALL
    -- region admins (platform admins: every region), for a project with nobody responsible:
    -- on the kind's admin menu entry, never on "My projects"
    SELECT o.admin_menu, o.id, o.kind, o.subject_key, 'subject', o.teammate_id
      FROM cand o, me
     WHERE o.admin_menu IS NOT NULL
       AND (me.role = 'platform-admin' OR (me.role = 'admin' AND o.region_id = me.region_id))
       -- Only ACTIVE managers and owners count as someone responsible: an inactive one cannot see
       -- the count, so they must not hide it from the region's admins (review, 18 Nov).
       AND NOT EXISTS (SELECT 1 FROM public.project_assignment pa JOIN public.teammate tm ON tm.id = pa.teammate_id
                        WHERE pa.project_id = o.project_id AND pa.role = 'manager' AND pa.effective @> now()
                          AND tm.is_active)
       AND (o.audience = 'project-managers-else-region-admins'
            OR NOT EXISTS (SELECT 1 FROM public.cou_owner co
                             JOIN public.project p ON p.cost_owning_unit_id = co.org_unit_id
                             JOIN public.teammate tm ON tm.id = co.teammate_id
                            WHERE p.id = o.project_id AND co.revoked_at IS NULL AND tm.is_active))
    UNION ALL
    -- unit owners see project kinds on their own menu entry (Business Units)
    SELECT o.owner_menu, o.id, o.kind, o.subject_key, 'subject', o.teammate_id
      FROM cand o, me
     WHERE o.owner_menu IS NOT NULL AND o.audience = 'project-managers-owners'
       AND EXISTS (SELECT 1 FROM public.cou_owner co JOIN public.project p ON p.cost_owning_unit_id = co.org_unit_id
                    WHERE p.id = o.project_id AND co.teammate_id = me.id AND co.revoked_at IS NULL)
  )
  SELECT DISTINCT s.menu, s.id, s.kind, s.subject_key,
         CASE WHEN s.count_by = 'person' THEN s.teammate_id::text ELSE s.kind || ':' || s.subject_key END
    FROM seen s WHERE s.menu IS NOT NULL
$$;

-- The menu counts: open things per menu entry, each counted once however many ways the viewer
-- qualifies (or the PEOPLE they are about, for a kind counted by person).
CREATE OR REPLACE FUNCTION alert_counts_for(p_kinds jsonb)
RETURNS TABLE (menu text, n bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v.menu, COUNT(DISTINCT v.thing) FROM public.alert_visible_for(p_kinds, NULL) v GROUP BY v.menu
$$;

-- One menu entry's list: one line per THING (kind, subject), never per episode (review M6).
-- The line carries the latest episode's facts and state, how many episodes opened since
-- `p_since` ("N times this week"), and what was sent about it to whom ("Send to a person",
-- PO Q2): a viewer sees the sends about things they can see, and nothing else.
CREATE OR REPLACE FUNCTION alert_list_for(p_kinds jsonb, p_menu text, p_since timestamptz)
RETURNS TABLE (
  kind text, subject_key text, condition_id uuid, project_id uuid, region_id uuid, teammate_id uuid,
  facts jsonb, opened_at timestamptz, last_seen_at timestamptz, cleared_at timestamptz,
  episodes bigint, sent jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH v AS (
    SELECT DISTINCT v.kind, v.subject_key FROM public.alert_visible_for(p_kinds, p_since) v WHERE v.menu = p_menu
  ), latest AS (
    SELECT DISTINCT ON (c.kind, c.subject_key) c.*
      FROM public.alert_condition c JOIN v ON v.kind = c.kind AND v.subject_key = c.subject_key
     ORDER BY c.kind, c.subject_key, c.opened_at DESC
  )
  SELECT l.kind, l.subject_key, l.id, l.project_id, l.region_id, l.teammate_id,
         l.facts, l.opened_at, l.last_seen_at, l.cleared_at,
         (SELECT COUNT(*) FROM public.alert_condition e
           WHERE e.kind = l.kind AND e.subject_key = l.subject_key
             AND (e.opened_at >= COALESCE(p_since, l.opened_at) OR e.id = l.id)),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'to', COALESCE(NULLIF(t.display_name, ''), t.email),
                    'by', n.facts->>'sentByName',
                    'at', n.sent_at) ORDER BY n.sent_at DESC)
             FROM public.alert_notice n JOIN public.teammate t ON t.id = n.teammate_id
            WHERE n.kind = 'sent-to-you' AND n.subject_key = 'sent:' || l.kind || ':' || l.subject_key
         ), '[]'::jsonb)
    FROM latest l
   ORDER BY l.cleared_at IS NOT NULL, l.opened_at DESC
$$;

-- The latest episode of one thing, if the viewer may see it on any menu entry (Send to a
-- person: only what you can see may be sent; a week of history, as the lists show).
CREATE OR REPLACE FUNCTION alert_visible_one(p_kinds jsonb, p_kind text, p_subject text)
RETURNS TABLE (condition_id uuid, region_id uuid, facts jsonb, cleared_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.id, c.region_id, c.facts, c.cleared_at
    FROM public.alert_condition c
   WHERE c.kind = p_kind AND c.subject_key = p_subject
     AND EXISTS (SELECT 1 FROM public.alert_visible_for(p_kinds, now() - interval '7 days') v
                  WHERE v.kind = p_kind AND v.subject_key = p_subject)
   ORDER BY c.opened_at DESC
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION alert_audience_ids(text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_inbox_refresh(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_deliver(text, text, text, text, uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_undeliver(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_report(text, text, uuid, uuid, uuid, uuid, jsonb, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_clear(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_clear_unseen(text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_clear_project(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_expire_notices(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_sweep(timestamptz, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_notify(text, text, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_mark_read(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_visible_for(jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_counts_for(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_list_for(jsonb, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION alert_visible_one(jsonb, text, text) FROM PUBLIC;
-- alert_audience_ids, alert_inbox_refresh and alert_visible_for are internal: only the definer functions call
-- them (as the owner), so nobody else may.
--
-- The rest: the app connects as the owner, or as the non-owner app role once enforcement is on
-- (server/db/rls-bootstrap.ts), so they are granted to both through PUBLIC. They are the
-- engine's verbs and take a kind and an audience from server/alerts/kinds.ts. Only server code
-- reaches them: a browser never runs SQL, the app is the database's only client, and a unit test
-- (tests/unit/alerts/inbox-writes.test.ts) refuses inbox writes outside server/alerts/. An actor who can
-- already run SQL as the app can write any table directly; these grant nothing beyond that
-- (docs/security-model.md: no machinery justified by sensitivity alone).
GRANT EXECUTE ON FUNCTION alert_deliver(text, text, text, text, uuid, uuid, uuid, uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_undeliver(uuid, uuid, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_report(text, text, uuid, uuid, uuid, uuid, jsonb, boolean) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_clear(text, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_clear_unseen(text, timestamptz, text) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_clear_project(uuid) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_expire_notices(timestamptz) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_sweep(timestamptz, int) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_notify(text, text, uuid, jsonb) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_mark_read(uuid[]) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_counts_for(jsonb) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_list_for(jsonb, text, timestamptz) TO PUBLIC;
GRANT EXECUTE ON FUNCTION alert_visible_one(jsonb, text, text) TO PUBLIC;
