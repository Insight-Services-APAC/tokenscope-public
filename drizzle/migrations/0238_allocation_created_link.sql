-- 0238 — an allocation keeps the link to the event that created it.
--   allocation.audit_event_id is overwritten by every edit, so a row lost its way back to its
--   creating event. created_event_id is written once, by the writer that inserts the row, and
--   created_at is the instant it came into being. The budget line replays from both.
-- Backfill guarantees, for rows that predate this migration:
--   1. A row with no allocation-updated event whose audit_event_id is a creation event (allocation
--      created, top-up added, split set, AI budget year set): created_event_id = that event and
--      created_at is its ts_recorded. A per-developer cap whose link a pool edit replaced points at
--      an update event, which is not a creation event, so it falls to step 3 and stays NULL.
--   2. An edited project pool row (baseline or top-up): created_event_id is set only when exactly one
--      creating event (top-up added, or allocation created for the project) carries the state the
--      first update started from, no other row has claimed it and no other edited row matches it
--      too; created_at is that event's ts_recorded. Two identical top-ups never share an event.
--   3. Every other row keeps created_event_id NULL, and created_at is the start of the range it
--      started with, never later than its first update. NULL means "not known": a reader counts
--      the row over its range and names nobody as having asked.
-- Re-running changes nothing: steps 1 and 2 touch only rows whose link is still NULL, and step 3
-- recomputes the same instant from the same history.

ALTER TABLE allocation ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE allocation ADD COLUMN IF NOT EXISTS created_event_id uuid REFERENCES audit_event(id);

UPDATE allocation a
   SET created_event_id = a.audit_event_id,
       created_at = e.ts_recorded
  FROM audit_event e
 WHERE a.created_event_id IS NULL
   AND e.id = a.audit_event_id
   AND e.event_type IN ('allocation-created', 'allocation-topup-added', 'allocation-split-set', 'ai-budget-year-set')
   AND NOT EXISTS (
     SELECT 1 FROM audit_event u
      WHERE u.subject_kind = 'allocation' AND u.subject_id = a.id AND u.event_type = 'allocation-updated');

WITH first_update AS (
  SELECT DISTINCT ON (u.subject_id)
         u.subject_id AS allocation_id,
         u.ts_recorded AS at,
         (u.payload->'before'->>'budget_usd')::numeric AS before_usd,
         (u.payload->'before'->>'effective')::tstzrange AS before_effective
    FROM audit_event u
   WHERE u.subject_kind = 'allocation' AND u.event_type = 'allocation-updated'
   ORDER BY u.subject_id, u.ts_recorded, u.id
), edited AS (
  SELECT a.id AS allocation_id, a.scope_id, a.allocation_kind, f.at, f.before_usd, f.before_effective
    FROM allocation a
    JOIN first_update f ON f.allocation_id = a.id
   WHERE a.created_event_id IS NULL
     AND a.scope_type = 'project' AND a.teammate_id IS NULL
     AND a.allocation_kind IN ('baseline', 'top-up')
), candidate AS (
  SELECT ed.allocation_id, e.id AS event_id, e.ts_recorded
    FROM edited ed
    JOIN audit_event e
      ON e.ts_recorded <= ed.at
     AND NOT EXISTS (SELECT 1 FROM allocation o WHERE o.created_event_id = e.id)
     AND ((ed.allocation_kind = 'top-up'
           AND e.event_type = 'allocation-topup-added' AND e.subject_kind = 'allocation'
           AND e.payload->'context'->>'scope_id' = ed.scope_id::text
           AND (e.payload->'after'->>'budget_usd')::numeric = ed.before_usd
           AND (e.payload->'after'->>'effective')::tstzrange = ed.before_effective)
       OR (ed.allocation_kind = 'baseline'
           AND e.event_type = 'allocation-created' AND e.subject_kind = 'project'
           AND e.subject_id = ed.scope_id
           AND (e.payload->>'budget_usd')::numeric = ed.before_usd
           AND (e.payload->>'effective')::tstzrange = ed.before_effective))
), sole AS (
  SELECT c.allocation_id, c.event_id, c.ts_recorded
    FROM candidate c
   WHERE (SELECT COUNT(*) FROM candidate x WHERE x.allocation_id = c.allocation_id) = 1
     AND (SELECT COUNT(*) FROM candidate y WHERE y.event_id = c.event_id) = 1
)
UPDATE allocation a
   SET created_event_id = s.event_id,
       created_at = s.ts_recorded
  FROM sole s
 WHERE a.id = s.allocation_id AND a.created_event_id IS NULL;

UPDATE allocation a
   SET created_at = x.at
  FROM (
    SELECT a2.id,
           LEAST(COALESCE(lower(f.before_effective), lower(a2.effective), 'infinity'::timestamptz),
                 COALESCE(f.at, 'infinity'::timestamptz)) AS at
      FROM allocation a2
      LEFT JOIN LATERAL (
        SELECT u.ts_recorded AS at, (u.payload->'before'->>'effective')::tstzrange AS before_effective
          FROM audit_event u
         WHERE u.subject_kind = 'allocation' AND u.subject_id = a2.id AND u.event_type = 'allocation-updated'
         ORDER BY u.ts_recorded, u.id
         LIMIT 1) f ON true
     WHERE a2.created_event_id IS NULL
  ) x
 WHERE a.id = x.id AND x.at < 'infinity'::timestamptz;
