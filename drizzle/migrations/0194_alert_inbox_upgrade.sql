-- The inbox upgrade for the alert module (issue 693, spec §5; plan build-plan.md §4 step 5).
--
-- Every producer now reports through server/alerts/ (migration 0192), and work is a count on the
-- page where it is done, never an inbox item. What today's inboxes still hold is cleaned up here,
-- CLOSED and never deleted (the audit of what was sent stays):
--
--   1. Open items of the kinds that moved to pages are closed ('moved-to-page'). They were work
--      for admins, owners and managers; the count on the page replaces them.
--   2. Open items of retired categories (untagged-backlog, structural-conflict) are closed
--      ('retired'), and so are forwarded copies (the inbox forward is gone; "Send to a person"
--      replaces it), whatever their category ('forward-retired').
--   3. About-you items are collapsed to one live item per person and kind: the newest stays and
--      lists every one of them as a line; the rest are closed ('collapsed'). The engine adds its
--      lines to the one that stays, after those.
--   4. Then, and only then, the one-live-item-per-kind index the engine relies on is created.
--
-- The two category lists below are server/alerts/kinds.ts as it stands (its page kinds, and
-- RETIRED_CATEGORIES); tests/unit/alerts/inbox-upgrade-migration.test.ts holds this file to it.
-- Step 3 needs no list: whatever is still live after 1 and 2 is about the person.
--
-- A deploy runs migrations before the new code serves; an old replica still writing through the
-- old dispatcher while this runs would race step 3 and step 4. The table is locked against
-- writes for the few statements below (thousands of rows, not millions). AFTER the commit, until
-- the old revision stops serving (minutes), its dispatcher's same-kind inserts are skipped (it
-- inserts ON CONFLICT DO NOTHING) and its inbox forward refuses with a unique violation: an
-- error for that one action, accepted for the overlap; nothing is lost.

LOCK TABLE inbox_item IN SHARE ROW EXCLUSIVE MODE;

-- 0. Requests already waiting (review, 19 Nov). Their condition is opened only when one is
--    submitted (server/projects/project-requests.ts notifyRequestSubmitted,
--    server/projects/budget-requests.ts), so a request pending at upgrade would vanish from the
--    counts while its old inbox item is closed below. Open each one's condition with the keys,
--    scope and facts those producers write.
INSERT INTO alert_condition (kind, subject_key, region_id, teammate_id, facts)
SELECT 'project-request', 'project-request:' || pr.id, pr.region_id, pr.requester_teammate_id,
       jsonb_build_object(
         'line', 'Project request: ' || pr.display_name,
         'requestId', pr.id,
         'displayName', pr.display_name,
         'requesterName', COALESCE(rq.display_name, rq.email),
         'regionCode', r.code,
         'unitName', ou.display_name,
         'budgetUsd', pr.budget_usd::text,
         'actionHref', '/admin/project-requests/' || pr.id,
         'href', '/admin/project-requests/' || pr.id)
  FROM project_request pr
  JOIN teammate rq ON rq.id = pr.requester_teammate_id
  JOIN region r ON r.id = pr.region_id
  JOIN org_unit ou ON ou.id = pr.cost_owning_unit_id
 WHERE pr.status = 'pending'
ON CONFLICT DO NOTHING;

INSERT INTO alert_condition (kind, subject_key, project_id, region_id, teammate_id, facts)
SELECT 'quota-request', 'quota-request:' || q.id, q.project_id, p.region_id, q.requester_teammate_id,
       jsonb_build_object(
         'line', 'Budget request on ' || p.code,
         'quota_request_id', q.id,
         'project_code', p.code,
         'project_name', p.display_name,
         'requester_name', COALESCE(rq.display_name, rq.email),
         'amount_usd', q.amount_usd::text,
         'reason', q.reason,
         'href', '/projects/' || p.code)
  FROM quota_request q
  JOIN project p ON p.id = q.project_id
  JOIN teammate rq ON rq.id = q.requester_teammate_id
 WHERE q.status = 'pending'
ON CONFLICT DO NOTHING;

-- 1. Work moved to pages.
UPDATE inbox_item
   SET ack_state = 'resolved', ack_at = now(),
       body = COALESCE(body, '{}'::jsonb) || jsonb_build_object('closed_reason', 'moved-to-page')
 WHERE ack_state IN ('unread', 'read', 'acknowledged')
   AND category IN (
     'over-budget', 'budget-nearly-used', 'quota-request', 'project-request',
     'over-emission-escalated', 'sync-conflict', 'connector-health',
     'copilot-bill-unsettled', 'copilot-bill-unclassified', 'github-coverage-gap',
     'read-path-stale', 'joiner-selection-cap', 'attribution-gap', 'ops-alert'
   );

-- 2. Retired categories, and forwarded copies of anything.
UPDATE inbox_item
   SET ack_state = 'resolved', ack_at = now(),
       body = COALESCE(body, '{}'::jsonb) || jsonb_build_object('closed_reason', 'retired')
 WHERE ack_state IN ('unread', 'read', 'acknowledged')
   AND category IN ('untagged-backlog', 'structural-conflict');

UPDATE inbox_item
   SET ack_state = 'resolved', ack_at = now(),
       body = body || jsonb_build_object('closed_reason', 'forward-retired')
 WHERE ack_state IN ('unread', 'read', 'acknowledged')
   AND body ? 'forwarded_from_inbox_item_id';

-- 3. About you: one live item per person and kind, and NOTHING it said is lost (review, 19 Nov).
--    The newest live item stays and lists every live item of that kind as a legacy line (its
--    subject, its body, its link), first, ahead of whatever the engine adds; the engine keeps
--    legacy lines until the person closes the item (alert_inbox_refresh, mig 0192). The other
--    rows are closed ('collapsed') and stay readable under Closed. A person with one live item
--    of a kind is left exactly as they were. Anything still live of a category no kind declares
--    is treated the same, so the index below holds for every row.
WITH live AS (
  SELECT i.id, i.recipient_teammate_id, i.category, i.subject, i.body, i.created_at,
         i.related_entity_kind, i.related_entity_id,
         row_number() OVER w AS rn, count(*) OVER (PARTITION BY i.recipient_teammate_id, i.category) AS n,
         first_value(i.id) OVER w AS keep_id
    FROM inbox_item i
   WHERE i.ack_state IN ('unread', 'read', 'acknowledged')
  WINDOW w AS (PARTITION BY i.recipient_teammate_id, i.category ORDER BY i.created_at DESC, i.id DESC)
), merged AS (
  SELECT keep_id, count(*) AS n,
         jsonb_agg(jsonb_build_object(
           'legacyItemId', id,
           'facts', COALESCE(body, '{}'::jsonb) || jsonb_build_object(
             'line', subject, 'relatedEntityKind', related_entity_kind, 'relatedEntityId', related_entity_id))
           ORDER BY created_at, id) AS lines
    FROM live WHERE n > 1
   GROUP BY keep_id
), kept AS (
  UPDATE inbox_item i
     SET body = jsonb_build_object('module', true, 'lines', m.lines, 'legacy_lines', m.lines),
         subject = i.subject || ' (and ' || (m.n - 1) || ' earlier)',
         related_entity_kind = NULL, related_entity_id = NULL
    FROM merged m
   WHERE i.id = m.keep_id
  RETURNING i.id
)
UPDATE inbox_item i
   SET ack_state = 'resolved', ack_at = now(),
       body = COALESCE(i.body, '{}'::jsonb) || jsonb_build_object('closed_reason', 'collapsed')
  FROM live
 WHERE i.id = live.id AND live.rn > 1;

-- 4. The engine's rule, now true of the data: one live item per person and kind (spec Q2).
--    It supersedes the per-event coverage-gap index of 0108 (that kind writes no items now).
CREATE UNIQUE INDEX inbox_item_one_live_per_kind
  ON inbox_item (recipient_teammate_id, category)
  WHERE ack_state IN ('unread', 'read', 'acknowledged');
DROP INDEX IF EXISTS inbox_github_coverage_gap_open_unique;
