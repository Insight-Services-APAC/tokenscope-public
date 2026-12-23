-- 0270: reclassified sessions that were still running let go of the tag (issue 1257).
--
-- Reclassifying a session left its latest work stretch as the person's own word with no end, and stored the tag as the
-- session's own (session_assignment.activity). So everything the session did afterwards took last week's tag, and the
-- labels of an orchestrator, the assistant or detection were refused as overruled. The app now puts the earlier label back
-- itself (server/work/relabel.ts); this file does it for the sessions reclassified before that.
--
-- A session is released when its latest `sessions-reclassified` event with an activity still decides what it is labelled:
-- its latest stretch is a person's with that very activity, and no person set a stretch after the event. Where
-- one did, the session is left as it is: usage between the two keeps the tag the person gave it. For each released session:
--   1. An unlabelled stretch starts at the reclassify, so usage from the time in between that arrives late is not given
--      a tag either: the labels refused in that time were not kept.
--   2. The label that was in force before starts at the moment this session is released: the latest stretch the audit trail
--      (`work-stretch-set`) shows for the session. None, or Release (which would count its work item as delivered): unlabelled.
--      The app also puts back the folder's default activity (`.claude/settings.local.json`) when a session had no earlier label. That
--      can't be done here: the reclassify wrote its tag over the default on every row there was, and each row since was
--      given the tag in place of the default it arrived with, so no row still shows it. Such a session stays unlabelled
--      until its next label; a new session in that folder takes the default as usual.
--   3. The session's own tag goes back to what the person had tagged it with before the reclassify, or is cleared when they
--      had not, where only the reclassify put it there. The app never overwrites that tag any more, so it leaves the same.
--   4. Usage recorded from the reclassify on that carries the inherited tag takes the tag the person has left on the session, or
--      none, and is no longer marked as set by a person, so a later tag or clear reaches it as it reaches any other usage. Its use
--      case goes; the work item stays. Usage up to the reclassify keeps the person's tag. Rows below the archive floor are left
--      alone. ts_recorded moves, which is what makes usage_rollup_daily, usage_session_daily and spend_rollup_daily rebuild
--      those days.
-- The tag the person has left is what the session's own tag holds now, since the reclassify wrote its own there:
--   another activity: chosen since.
--   the same activity: theirs when they tagged the session again since. Otherwise it is only the reclassify's, and theirs is
--     the last one the audit trail (`session-tagged`) shows from before it. A project-only tag looks the same there, except
--     from the three callers that never set an activity, so it counts as theirs.
--   nothing: cleared since, whatever was tagged in between.
-- Where they chose one since, an earlier label of their own does not come back in step 2, because it would outrank it. Over a
-- tag from before the reclassify it does come back, as it outranked that one then.
--
-- COST. Driven by the few `sessions-reclassified` events (audit_event_type_ts), then one session at a time through the
-- session indexes, so no statement reads audit_event or the ledger whole.
-- Safe to run again: a released session has a stretch at or after the reclassify that is not a person's, and one
-- reclassified by the new app has its person stretch at the epoch.

DO $$
DECLARE
  s record;
  cur record;
  back_activity text;
  back_use_case text;
  back_source text;
  back_repo text;
  person_set boolean;
  tagged_again boolean;
  own_tag text;
  chosen_since boolean;
  gap_from timestamptz;
  floor_at timestamptz;
BEGIN
  -- The archive floor row first, as every writer of the ledger takes it (server/usage/archive-guard.ts).
  PERFORM 1 FROM provider_usage_archive_state WHERE id = 'singleton' FOR SHARE;
  floor_at := usage_edit_floor()::timestamp AT TIME ZONE 'UTC';

  FOR s IN
    SELECT DISTINCT ON (e.teammate_id, e.sid)
           e.teammate_id, e.sid, e.tag, e.at,
           CASE WHEN e.sid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN e.sid::uuid END AS subject
      FROM (
        SELECT ae.id, ae.actor_teammate_id AS teammate_id, ae.payload->>'activity' AS tag, ae.ts_recorded AS at,
               jsonb_array_elements_text(CASE WHEN jsonb_typeof(ae.payload->'session_ids') = 'array'
                                              THEN ae.payload->'session_ids' ELSE '[]'::jsonb END) AS sid
          FROM audit_event ae
         WHERE ae.event_type = 'sessions-reclassified'
           AND ae.actor_teammate_id IS NOT NULL
           AND ae.payload->>'activity' IS NOT NULL
      ) e
     ORDER BY e.teammate_id, e.sid, e.at DESC, e.id DESC
  LOOP
    SELECT ws.source, ws.activity, ws.work_item, ws.ts_from INTO cur
      FROM work_stretch ws
     WHERE ws.claude_session_id = s.sid AND ws.teammate_id = s.teammate_id
     ORDER BY ws.ts_from DESC, ws.created_at DESC
     LIMIT 1;
    CONTINUE WHEN NOT FOUND OR cur.source <> 'person' OR cur.activity IS DISTINCT FROM s.tag;
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM work_stretch ws
       WHERE ws.claude_session_id = s.sid AND ws.teammate_id = s.teammate_id
         AND ((ws.source <> 'person' AND ws.ts_from >= s.at)
              OR (ws.source = 'person' AND ws.ts_from = 'epoch'::timestamptz)));

    -- A session id that is not a uuid is audited with no subject and found by its person instead.
    SELECT COALESCE(bool_or(ae.event_type = 'work-stretch-set' AND ae.payload->'after'->>'source' = 'person'), false),
           COALESCE(bool_or(ae.event_type = 'session-tagged' AND ae.payload->>'activity' = s.tag
                            AND ae.actor_system IS DISTINCT FROM 'mcp-reclassify-sessions'
                            AND ae.actor_system IS DISTINCT FROM 'home-repo-group'
                            AND ae.actor_system IS DISTINCT FROM 'mcp-worklist-bulk'), false)
      INTO person_set, tagged_again
      FROM audit_event ae
     WHERE ae.subject_kind = 'session'
       AND (ae.subject_id = s.subject OR (s.subject IS NULL AND ae.subject_id IS NULL))
       AND ae.actor_teammate_id = s.teammate_id
       AND ae.ts_recorded > s.at
       AND ae.event_type IN ('work-stretch-set', 'session-tagged')
       AND ae.payload->>'claude_session_id' = s.sid;
    CONTINUE WHEN person_set;

    SELECT NULLIF(sa.activity, '') INTO own_tag
      FROM session_assignment sa
     WHERE sa.claude_session_id = s.sid AND sa.teammate_id = s.teammate_id;
    chosen_since := own_tag IS NOT NULL AND (own_tag <> s.tag OR tagged_again);
    IF own_tag = s.tag AND NOT tagged_again THEN
      own_tag := (
        SELECT NULLIF(ae.payload->>'activity', '')
          FROM audit_event ae
         WHERE ae.subject_kind = 'session'
           AND (ae.subject_id = s.subject OR (s.subject IS NULL AND ae.subject_id IS NULL))
           AND ae.actor_teammate_id = s.teammate_id
           AND ae.ts_recorded < s.at
           AND ae.event_type = 'session-tagged'
           AND ae.actor_system IS DISTINCT FROM 'mcp-reclassify-sessions'
           AND ae.actor_system IS DISTINCT FROM 'home-repo-group'
           AND ae.actor_system IS DISTINCT FROM 'mcp-worklist-bulk'
           AND ae.payload->>'claude_session_id' = s.sid
         ORDER BY ae.ts_recorded DESC, ae.id DESC
         LIMIT 1);
    END IF;

    -- The stretch still holds its repository; what it was labelled is only in the audit trail.
    SELECT ae.payload->'after'->>'activity', ae.payload->'after'->>'use_case', ae.payload->'after'->>'source', ws.repo_fingerprint
      INTO back_activity, back_use_case, back_source, back_repo
      FROM audit_event ae
      JOIN work_stretch ws
        ON ws.claude_session_id = s.sid AND ws.teammate_id = s.teammate_id
       AND ws.id::text = ae.payload->'after'->>'id'
     WHERE ae.subject_kind = 'session'
       AND (ae.subject_id = s.subject OR (s.subject IS NULL AND ae.subject_id IS NULL))
       AND ae.actor_teammate_id = s.teammate_id
       AND ae.event_type = 'work-stretch-set'
       AND ae.payload->>'claude_session_id' = s.sid
     ORDER BY ws.ts_from DESC, ws.created_at DESC
     LIMIT 1;
    -- A person's label outranks the session's own tag, so it may not come back over a tag they chose since.
    IF back_activity IS NULL OR lower(back_activity) = 'release' OR (chosen_since AND back_source = 'person') THEN
      back_activity := NULL;
      back_use_case := NULL;
      back_source := 'detection';
    END IF;

    gap_from := GREATEST(s.at, cur.ts_from);
    INSERT INTO work_stretch (teammate_id, claude_session_id, activity, use_case, work_item, source, ts_from, repo_fingerprint, created_at)
    VALUES (s.teammate_id, s.sid, NULL, NULL, cur.work_item, 'detection', gap_from, back_repo, clock_timestamp());
    INSERT INTO work_stretch (teammate_id, claude_session_id, activity, use_case, work_item, source, ts_from, repo_fingerprint, created_at)
    VALUES (s.teammate_id, s.sid, back_activity, back_use_case, cur.work_item, back_source, GREATEST(clock_timestamp(), gap_from),
            back_repo, clock_timestamp());

    IF own_tag IS NULL THEN
      DELETE FROM session_assignment sa
       WHERE sa.claude_session_id = s.sid AND sa.teammate_id = s.teammate_id AND sa.activity = s.tag
         AND sa.project_id IS NULL AND NOT sa.no_project AND sa.dismissed_at IS NULL;
    END IF;
    IF NOT chosen_since THEN
      UPDATE session_assignment sa SET activity = own_tag
       WHERE sa.claude_session_id = s.sid AND sa.teammate_id = s.teammate_id AND sa.activity = s.tag;
    END IF;

    -- clock_timestamp(), not the transaction's start: the rollup gate allows a write one minute.
    UPDATE attribution_record ar
       SET activity = own_tag, use_case = NULL, work_source = NULL, ts_recorded = clock_timestamp()
     WHERE ar.claude_session_id = s.sid AND ar.teammate_id = s.teammate_id
       AND ar.ts_event >= s.at AND ar.ts_event >= floor_at
       AND ar.activity = s.tag AND ar.work_source = 'person';
  END LOOP;
END $$;
