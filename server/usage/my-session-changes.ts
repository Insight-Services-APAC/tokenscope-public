// why(invariant): a change from the person's list goes through the one tagging function of each source, so it obeys the same rules as tagging one; this file only picks them, keeps what was there before, and puts it back.
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ServerClock } from '../../shared/reports/clock'
import type {
  ChangeSkipped,
  SessionBefore,
  SessionChangesBody,
  SessionChangesResponse,
  SessionRef,
  SessionUndoBody,
} from '../../shared/schemas/my-month'
import { recordAuditEvents } from '../db/audit'
import { sessionTagXactLock } from '../db/advisory-lock'
import { endedProjectExpr } from '../db/project-predicates'
import { tagM365SessionTx } from '../m365/tag-session'
import { tagSessionTx, type TagAxes } from '../utils/tag-session'
import { tagUnaccountedTx } from '../utils/tag-unaccounted'
import { lockArchiveFloor } from './archive-guard'
import { hasAutomaticKind, hasKindAnswer, hasProjectAnswer, isChecked, labelsOf, largest, lockedOf, monthPartsOf } from './my-session-rows'
import { isFrozenOnEndedError, rebuildSpanWhereAssigned } from './own-choice'
import { itemKey, loadMyWork, lockRecordRows, type MyWork, type WorkItem } from './spend/my-sessions'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const ACTOR = 'me-sessions-changes'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const SKIPPED_BY_TYPE: Record<string, ChangeSkipped> = {
  'archived-day': 'archived',
  'not-a-member': 'not-member',
  'not-covered': 'not-member',
  // why(invariant): the item was read as the caller's, so a tagging function that does not find it has no record it can label.
  'no-record': 'not-taggable',
}

function skipReason(err: unknown): ChangeSkipped | null {
  if (isFrozenOnEndedError(err)) return 'ended-project'
  const type = (err as { data?: { type?: string } }).data?.type?.split('/').pop()
  return (type && SKIPPED_BY_TYPE[type]) || null
}

function beforeOf(work: MyWork, item: WorkItem): SessionBefore {
  const parts = monthPartsOf(item, work).length ? monthPartsOf(item, work) : item.parts
  const assigned = item.source === 'session' ? work.assignments.get(item.id) : undefined
  const projectId = assigned?.projectId ?? largest(parts, (p) => p.projectId).value
  return {
    project_id: projectId,
    no_project: assigned?.noProject ?? (projectId === null && parts.some((p) => p.by === 'person')),
    activity: largest(parts, (p) => p.kind).value,
    checked: isChecked(work, item),
  }
}

// why(invariant): items are locked in one order, so two changes over the same items cannot wait on each other.
async function lockItems(tx: Tx, teammateId: string, refs: readonly SessionRef[]): Promise<SessionRef[]> {
  const unique = [...new Map(refs.map((r) => [itemKey(r), { source: r.source, id: r.id }])).values()].sort((a, b) =>
    itemKey(a).localeCompare(itemKey(b)),
  )
  await lockArchiveFloor(tx)
  for (const r of unique) if (r.source === 'session') await tx.execute(sessionTagXactLock(r.id, teammateId))
  await lockRecordRows(tx, teammateId, unique)
  return unique
}

function snapshotSql(teammateId: string, ref: SessionRef): SQL {
  const teammate = sql`${teammateId}::uuid`
  const review = sql`(SELECT jsonb_build_object('labels', r.checked_labels, 'at', r.checked_at) FROM session_review r
    WHERE r.teammate_id = ${teammate} AND r.source = ${ref.source} AND r.item_id = ${ref.id})`
  if (ref.source === 'session') {
    return sql`jsonb_build_object(
      'review', ${review},
      'assignment', (SELECT to_jsonb(sa) FROM session_assignment sa WHERE sa.teammate_id = ${teammate} AND sa.claude_session_id = ${ref.id}),
      'stretches', (SELECT jsonb_agg(jsonb_build_object('id', ws.id, 'activity', ws.activity, 'use_case', ws.use_case, 'source', ws.source))
                      FROM work_stretch ws WHERE ws.teammate_id = ${teammate} AND ws.claude_session_id = ${ref.id}),
      'rows', (SELECT jsonb_agg(to_jsonb(g)) FROM (
                 SELECT ar.project_id, ar.cost_owning_unit_id, ar.project_basis, ar.activity, ar.use_case, ar.work_source,
                        jsonb_agg(ar.id) AS ids
                   FROM attribution_record ar
                  WHERE ar.teammate_id = ${teammate} AND ar.claude_session_id = ${ref.id}
                  GROUP BY 1, 2, 3, 4, 5, 6) g))`
  }
  const table = sql.raw(ref.source === 'provider-day' ? 'unaccounted_usage' : 'm365_session')
  return sql`jsonb_build_object('review', ${review},
    'row', (SELECT to_jsonb(d) FROM ${table} d WHERE d.teammate_id = ${teammate} AND d.id = ${ref.id}::uuid))`
}

// why(invariant): what a change left behind, over everything an undo puts back and every row the session has now. Usage or a label that arrived since is not in what was kept, so an undo then says so instead of leaving a session half moved.
const FINGERPRINT = sql`md5(jsonb_build_object(
  'rows', (SELECT jsonb_agg(to_jsonb(g) ORDER BY g) FROM (
             SELECT ar.project_id, ar.cost_owning_unit_id, ar.project_basis, ar.activity, ar.use_case, ar.work_source, COUNT(*) AS n
               FROM attribution_record ar
              WHERE r.source = 'session' AND ar.teammate_id = r.teammate_id AND ar.claude_session_id = r.item_id
              GROUP BY 1, 2, 3, 4, 5, 6) g),
  'stretches', (SELECT jsonb_agg(jsonb_build_array(ws.id, ws.activity, ws.use_case, ws.source) ORDER BY ws.id) FROM work_stretch ws
                 WHERE r.source = 'session' AND ws.teammate_id = r.teammate_id AND ws.claude_session_id = r.item_id),
  'assignment', (SELECT jsonb_build_array(sa.project_id, sa.activity, sa.no_project, sa.dismissed_at) FROM session_assignment sa
                  WHERE r.source = 'session' AND sa.teammate_id = r.teammate_id AND sa.claude_session_id = r.item_id),
  'day', (SELECT jsonb_build_array(uu.project_id, uu.project_basis, uu.activity, uu.dismissed_at) FROM unaccounted_usage uu
           WHERE r.source = 'provider-day' AND uu.teammate_id = r.teammate_id AND uu.id::text = r.item_id),
  'm365', (SELECT jsonb_build_array(s.project_id, s.project_basis, s.activity, s.dismissed_at) FROM m365_session s
            WHERE r.source = 'm365-session' AND s.teammate_id = r.teammate_id AND s.id::text = r.item_id),
  'checked', r.checked_labels)::text)`

const refsSql = (refs: readonly SessionRef[]): SQL =>
  sql`(r.source, r.item_id) IN (SELECT * FROM unnest(${sql.param(refs.map((x) => x.source))}::text[], ${sql.param(refs.map((x) => x.id))}::text[]))`

async function markChecked(tx: Tx, teammateId: string, clock: ServerClock, refs: readonly SessionRef[]): Promise<void> {
  const work = await loadMyWork(tx, teammateId, { month: clock.today.slice(0, 7), clock, only: [...refs] })
  const rows = work.items.map((i) => ({ source: i.source, item_id: i.id, labels: labelsOf(i) }))
  if (rows.length === 0) return
  await tx.execute(sql`
    INSERT INTO session_review (teammate_id, source, item_id, checked_labels, checked_at)
    SELECT ${teammateId}::uuid, x.source, x.item_id, x.labels, ${clock.now}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS x(source text, item_id text, labels text)
    ON CONFLICT (teammate_id, source, item_id) DO UPDATE SET checked_labels = EXCLUDED.checked_labels, checked_at = EXCLUDED.checked_at`)
}

// why(invariant): "checked" says the labels set automatically are right, so one the person has set since is not marked; a change from one automatic label to another is not detected.
function answeredSince(work: MyWork, item: WorkItem, set: SessionChangesBody['set']): boolean {
  if (item.dismissed) return true
  if (set.project_id !== undefined && hasProjectAnswer(item)) return true
  if (set.kind !== undefined && hasKindAnswer(item)) return true
  return set.checked === true && !hasAutomaticKind(work, item)
}

async function applyOne(tx: Tx, teammateId: string, ref: SessionRef, axes: TagAxes): Promise<void> {
  if (ref.source === 'session') await tagSessionTx(tx, teammateId, ref.id, axes, { actorSystem: ACTOR, ownToo: true })
  else if (ref.source === 'provider-day') await tagUnaccountedTx(tx, teammateId, ref.id, axes, { actorSystem: ACTOR })
  else await tagM365SessionTx(tx, teammateId, ref.id, axes, { actorSystem: ACTOR })
}

// why(perf): what undo needs can name thousands of rows, so the person's own is kept a day and dropped with their next change.
async function dropOldUndo(tx: Tx, teammateId: string, clock: ServerClock): Promise<void> {
  const old = sql`teammate_id = ${teammateId}::uuid AND (changed_at IS NULL OR changed_at < ${clock.now}::timestamptz - interval '1 day')`
  await tx.execute(sql`DELETE FROM session_review WHERE ${old} AND checked_labels IS NULL`)
  await tx.execute(sql`UPDATE session_review SET undo = NULL, undo_after = NULL, changed_at = NULL WHERE ${old} AND undo IS NOT NULL`)
}

export async function applySessionChanges(
  tx: Tx,
  teammateId: string,
  refs: readonly SessionRef[],
  set: SessionChangesBody['set'],
  clock: ServerClock,
  opts: { onlyUnset?: boolean } = {},
): Promise<SessionChangesResponse> {
  const items = await lockItems(tx, teammateId, refs)
  await dropOldUndo(tx, teammateId, clock)
  const work = await loadMyWork(tx, teammateId, { month: clock.today.slice(0, 7), clock, only: items })
  const byKey = new Map(work.items.map((i) => [itemKey(i), i]))
  const axes: TagAxes = {
    setProject: set.project_id !== undefined,
    projectVal: set.project_id ?? null,
    setActivity: set.kind !== undefined,
    activityVal: set.kind ?? null,
  }
  const out: SessionChangesResponse = { changed: [], skipped: [] }
  for (const ref of items) {
    const item = byKey.get(itemKey(ref))
    const locked = item ? lockedOf(work, item) : undefined
    const refused: ChangeSkipped | null = ref.id.startsWith('lane:') || locked === 'not-taggable'
      ? 'not-taggable'
      : !item
        ? 'not-yours'
        : locked === 'archived'
          ? 'archived'
          : // why(invariant): tagging leaves rows on an ended project where they are and says nothing when that is all of them, so it is said here.
            locked === 'ended-project' && axes.setProject
            ? 'ended-project'
            : opts.onlyUnset && answeredSince(work, item, set)
              ? 'changed-since'
              : null
    if (refused || !item) {
      out.skipped.push({ ...ref, reason: refused ?? 'not-yours' })
      continue
    }
    try {
      // why(invariant): one item is one savepoint: a refused item leaves nothing behind and the others still change.
      await tx.transaction(async (sp) => {
        await sp.execute(sql`
          INSERT INTO session_review (teammate_id, source, item_id, undo, undo_after, changed_at)
          SELECT ${teammateId}::uuid, ${ref.source}, ${ref.id}, ${snapshotSql(teammateId, ref)}, NULL, ${clock.now}::timestamptz
          ON CONFLICT (teammate_id, source, item_id) DO UPDATE SET undo = EXCLUDED.undo, undo_after = NULL, changed_at = EXCLUDED.changed_at`)
        if (axes.setProject || axes.setActivity) await applyOne(sp as unknown as Tx, teammateId, ref, axes)
      })
      out.changed.push({ ...ref, before: beforeOf(work, item) })
    } catch (err) {
      const reason = skipReason(err)
      if (!reason) throw err
      out.skipped.push({ ...ref, reason })
    }
  }
  if (out.changed.length === 0) return out
  if (set.checked) await markChecked(tx, teammateId, clock, out.changed)
  await tx.execute(sql`
    UPDATE session_review r SET undo_after = ${FINGERPRINT}
     WHERE r.teammate_id = ${teammateId}::uuid AND ${refsSql(out.changed)}`)
  return out
}

interface Stored extends Record<string, unknown> {
  source: SessionRef['source']
  item_id: string
  current: boolean
  ended: boolean
}

// why(invariant): an undo that would move usage off or onto a project that has ended is refused, as tagging is.
const MOVES_ENDED = sql`EXISTS (
  SELECT 1 FROM (
    SELECT ar.project_id AS now_p, (g->>'project_id')::uuid AS was_p
      FROM jsonb_array_elements(r.undo->'rows') g
      CROSS JOIN LATERAL jsonb_array_elements_text(g->'ids') i
      JOIN attribution_record ar ON ar.id = i::uuid AND ar.teammate_id = r.teammate_id AND ar.claude_session_id = r.item_id
     WHERE r.source = 'session'
    UNION ALL
    SELECT uu.project_id, (r.undo->'row'->>'project_id')::uuid FROM unaccounted_usage uu
     WHERE r.source = 'provider-day' AND uu.teammate_id = r.teammate_id AND uu.id::text = r.item_id
    UNION ALL
    SELECT s.project_id, (r.undo->'row'->>'project_id')::uuid FROM m365_session s
     WHERE r.source = 'm365-session' AND s.teammate_id = r.teammate_id AND s.id::text = r.item_id
  ) m
  JOIN project p ON p.id IN (m.now_p, m.was_p)
  WHERE m.now_p IS DISTINCT FROM m.was_p AND ${endedProjectExpr('p')})`

async function restore(tx: Tx, teammateId: string, ref: SessionRef): Promise<void> {
  const teammate = sql`${teammateId}::uuid`
  const undo = sql`(SELECT undo FROM session_review WHERE teammate_id = ${teammate} AND source = ${ref.source} AND item_id = ${ref.id})`
  if (ref.source === 'session') {
    await tx.execute(sql`
      UPDATE attribution_record ar
         SET project_id = x.project_id, cost_owning_unit_id = x.cost_owning_unit_id, project_basis = x.project_basis,
             activity = x.activity, use_case = x.use_case, work_source = x.work_source, ts_recorded = now()
        FROM (
          SELECT g.project_id, g.cost_owning_unit_id, g.project_basis, g.activity, g.use_case, g.work_source, i::uuid AS id
            FROM jsonb_to_recordset(${undo}->'rows') AS g(project_id uuid, cost_owning_unit_id uuid, project_basis text,
                 activity text, use_case text, work_source text, ids jsonb)
            CROSS JOIN LATERAL jsonb_array_elements_text(g.ids) i) x
       WHERE ar.id = x.id AND ar.teammate_id = ${teammate} AND ar.claude_session_id = ${ref.id}`)
    await tx.execute(sql`
      UPDATE work_stretch ws SET activity = x.activity, use_case = x.use_case, source = x.source
        FROM jsonb_to_recordset(COALESCE(NULLIF(${undo}->'stretches', 'null'::jsonb), '[]'::jsonb)) AS x(id uuid, activity text, use_case text, source text)
       WHERE ws.id = x.id AND ws.teammate_id = ${teammate} AND ws.claude_session_id = ${ref.id}`)
    await tx.execute(sql`DELETE FROM session_assignment WHERE teammate_id = ${teammate} AND claude_session_id = ${ref.id}`)
    await tx.execute(sql`
      INSERT INTO session_assignment
      SELECT (jsonb_populate_record(NULL::session_assignment, ${undo}->'assignment')).*
       WHERE jsonb_typeof(${undo}->'assignment') = 'object'`)
  } else if (ref.source === 'provider-day') {
    await tx.execute(sql`
      UPDATE unaccounted_usage d
         SET project_id = x.project_id, activity = x.activity, project_basis = x.project_basis, tagged_at = x.tagged_at,
             tagged_by = x.tagged_by, dismissed_at = x.dismissed_at, dismissed_cost_usd = x.dismissed_cost_usd
        FROM jsonb_populate_record(NULL::unaccounted_usage, ${undo}->'row') x
       WHERE d.id = ${ref.id}::uuid AND d.teammate_id = ${teammate}`)
  } else {
    await tx.execute(sql`
      UPDATE m365_session d
         SET project_id = x.project_id, activity = x.activity, project_basis = x.project_basis, tagged_at = x.tagged_at,
             tagged_by = x.tagged_by, dismissed_at = x.dismissed_at, dismissed_credits = x.dismissed_credits,
             dismissed_cost_usd = x.dismissed_cost_usd, updated_at = now()
        FROM jsonb_populate_record(NULL::m365_session, ${undo}->'row') x
       WHERE d.id = ${ref.id}::uuid AND d.teammate_id = ${teammate}`)
  }
  await tx.execute(sql`
    UPDATE session_review SET checked_labels = undo->'review'->>'labels', checked_at = (undo->'review'->>'at')::timestamptz,
           undo = NULL, undo_after = NULL, changed_at = NULL
     WHERE teammate_id = ${teammate} AND source = ${ref.source} AND item_id = ${ref.id}`)
}

export async function undoSessionChanges(
  tx: Tx,
  teammateId: string,
  requested: SessionUndoBody['items'],
  clock: ServerClock,
): Promise<SessionChangesResponse> {
  const items = await lockItems(tx, teammateId, requested)
  const work = await loadMyWork(tx, teammateId, { month: clock.today.slice(0, 7), clock, only: items })
  const byKey = new Map(work.items.map((i) => [itemKey(i), i]))
  // why(security): only the caller's own kept state is ever read back; nothing in the request says what to restore.
  const stored = new Map(
    [
      ...(await tx.execute<Stored>(sql`
        SELECT r.source, r.item_id, r.undo_after IS NOT DISTINCT FROM ${FINGERPRINT} AS current, ${MOVES_ENDED} AS ended
          FROM session_review r
         WHERE r.teammate_id = ${teammateId}::uuid AND r.undo IS NOT NULL AND ${refsSql(items)}
           -- why(invariant): the person's change of another item drops old undo state, so what was read here stays until it is put back
           FOR UPDATE OF r`)),
    ].map((s) => [itemKey({ source: s.source, id: s.item_id }), s]),
  )
  const out: SessionChangesResponse = { changed: [], skipped: [] }
  const days = new Set<string>()
  for (const ref of items) {
    const item = byKey.get(itemKey(ref))
    const kept = stored.get(itemKey(ref))
    const before = item ? beforeOf(work, item) : null
    const reason: ChangeSkipped | null = !item
      ? 'not-yours'
      : lockedOf(work, item) === 'archived'
        ? 'archived'
        : !kept?.current
          ? 'changed-since'
          : kept.ended
            ? 'ended-project'
            : null
    if (reason || !item || !before) {
      out.skipped.push({ ...ref, reason: reason ?? 'not-yours' })
      continue
    }
    await restore(tx, teammateId, ref)
    for (const p of item.parts) days.add(p.day)
    out.changed.push({ ...ref, before })
  }
  if (out.changed.length === 0) return out
  await rebuildSpanWhereAssigned(tx, teammateId, [...days])
  await recordAuditEvents(
    tx,
    out.changed.map((c) => ({
      eventType: 'session-tag-undone',
      actorTeammateId: teammateId,
      actorSystem: ACTOR,
      subjectKind: c.source,
      subjectId: UUID.test(c.id) ? c.id : null,
      payload: { item_id: c.id },
    })),
  )
  return out
}
