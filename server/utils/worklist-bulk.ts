import { createError } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { conversationKeyExpr, unallocatedConversationSpendExpr } from '../db/conversation-key'
import { sessionTagXactLock } from '../db/advisory-lock'
import { assertSelectionNotArchived, lockArchiveFloor } from '../usage/archive-guard'
import { tagSessionTx } from './tag-session'
import { tagUnaccountedTx } from './tag-unaccounted'
import {
  daysOnEnded,
  isFrozenOnEndedError,
  markDaysNotOnProject,
  markSessionsNotOnProject,
  releaseDaysToLadder,
  releaseSessionsToLadder,
  sessionsWhollyOnEnded,
} from '../usage/own-choice'
import type { WorklistBulkBody, WorklistBulkResult } from '#shared/schemas/worklist'
import { m365RowVisibleSql } from '../m365/people'
import { tagM365SessionTx } from '../m365/tag-session'
import {
  dismissM365Sessions,
  lockM365Sessions,
  m365SessionsOnEnded,
  restoreM365Sessions,
} from '../m365/session-decisions'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const ACTOR_SYSTEM = 'me-worklist-bulk'

function inList(values: string[]): SQL {
  return sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )
}

// why(security): conversation ids are client-supplied free text; echo only id-shaped ones and count the rest.
function safeIds(ids: string[], limit = 3): string {
  const shown = ids.slice(0, limit).map((id) => (/^[\w.:-]{1,256}$/.test(id) ? id : '(unprintable id)'))
  return shown.join(', ') + (ids.length > limit ? ', …' : '')
}

const NOUN = { session: 'session', day: 'day', 'm365-session': 'Microsoft 365 Copilot session' } as const

function forbidUnowned(kind: keyof typeof NOUN, missing: string[]): never {
  const noun = `${NOUN[kind]}${missing.length === 1 ? '' : 's'}`
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/not-yours',
      title: 'Some items are not yours',
      status: 403,
      detail:
        `${missing.length} selected ${noun} ${missing.length === 1 ? 'is' : 'are'} not yours or not recorded yet ` +
        `(${safeIds(missing)}). Nothing was changed — refresh and try again.`,
    },
  })
}

function conflictAlreadyTagged(kind: keyof typeof NOUN, ids: string[]): never {
  const noun = `${NOUN[kind]}${ids.length === 1 ? '' : 's'}`
  throw createError({
    statusCode: 409,
    statusMessage: 'Already tagged',
    data: {
      type: 'https://tokenscope.example.com/errors/conflict',
      title: 'Already tagged',
      status: 409,
      detail:
        `${ids.length} selected ${noun} ${ids.length === 1 ? 'has' : 'have'} already been tagged ` +
        `(${safeIds(ids)}), so ${ids.length === 1 ? 'it' : 'they'} can't be dismissed. ` +
        'Nothing was changed — refresh to see the current state.',
    },
  })
}

export async function applyWorklistBulk(
  tx: Tx,
  teammateId: string,
  body: WorklistBulkBody,
  opts: { actorSystem?: string } = {},
): Promise<WorklistBulkResult> {
  const actorSystem = opts.actorSystem ?? ACTOR_SYSTEM
  const sessions = [...new Set(body.sessions)]
  const unaccounted = [...new Set(body.unaccounted)]
  const m365 = [...new Set(body.m365_sessions)]

  await lockArchiveFloor(tx)
  for (const sid of [...sessions].sort()) {
    await tx.execute(sessionTagXactLock(sid, teammateId))
  }

  if (sessions.length > 0) {
    const owned = await tx.execute<{ k: string }>(sql`
      SELECT DISTINCT ${conversationKeyExpr('ar')} AS k
        FROM attribution_record ar
       WHERE ar.teammate_id = ${teammateId}::uuid
         AND ${conversationKeyExpr('ar')} IN (${inList(sessions)})
    `)
    const found = new Set([...owned].map((r) => r.k))
    const missing = sessions.filter((s) => !found.has(s))
    if (missing.length > 0) forbidUnowned('session', missing)
  }
  const dayState = new Map<string, boolean>()
  const dayOpen = new Map<string, boolean>()
  if (unaccounted.length > 0) {
    const owned = await tx.execute<{ id: string; decided: boolean; open: boolean }>(sql`
      SELECT id::text AS id,
             (project_id IS NOT NULL OR activity IS NOT NULL) AS decided,
             (project_id IS NULL AND dismissed_at IS NULL AND project_basis IS DISTINCT FROM 'person-none') AS open
        FROM unaccounted_usage
       WHERE teammate_id = ${teammateId}::uuid AND id IN (${inList(unaccounted)})
         AND ${m365RowVisibleSql(sql`tool`)}
       ORDER BY id
       FOR UPDATE
    `)
    for (const r of owned) {
      dayState.set(r.id, r.decided)
      dayOpen.set(r.id, r.open)
    }
    const missing = unaccounted.filter((id) => !dayState.has(id))
    if (missing.length > 0) forbidUnowned('day', missing)
  }

  const m365State = await lockM365Sessions(tx, teammateId, m365)
  if (m365.length > 0) {
    const missing = m365.filter((id) => !m365State.has(id))
    if (missing.length > 0) forbidUnowned('m365-session', missing)
  }

  if (body.action === 'tag') {
    const axes = {
      setProject: body.project_id !== undefined,
      projectVal: body.project_id ?? null,
      setActivity: body.activity !== undefined,
      activityVal: body.activity ?? null,
    }
    let keptOnEnded = 0
    let taggedSessions = 0
    let taggedDays = 0
    let tagSessions = sessions
    let tagDays = unaccounted
    let skippedDecided = 0
    if (body.only_undecided) {
      // why(invariant): the session locks and the day row locks are held, so what is undecided now is still undecided when the tag below writes.
      if (sessions.length > 0) {
        const decided = await tx.execute<{ k: string }>(sql`
          SELECT claude_session_id AS k FROM session_assignment
           WHERE teammate_id = ${teammateId}::uuid
             AND claude_session_id IN (${inList(sessions)})
             AND (project_id IS NOT NULL OR no_project OR dismissed_at IS NOT NULL)
        `)
        const gone = new Set([...decided].map((r) => r.k))
        tagSessions = sessions.filter((s) => !gone.has(s))
        skippedDecided += sessions.length - tagSessions.length
      }
      tagDays = unaccounted.filter((id) => dayOpen.get(id) === true)
      skippedDecided += unaccounted.length - tagDays.length
    }
    for (const sid of tagSessions) {
      try {
        const res = await tagSessionTx(tx, teammateId, sid, axes, { actorSystem })
        taggedSessions += 1
        if (res.kept_on_ended) keptOnEnded += 1
      } catch (err) {
        if (!isFrozenOnEndedError(err)) throw err
        keptOnEnded += 1
      }
    }
    for (const id of [...tagDays].sort()) {
      try {
        await tagUnaccountedTx(tx, teammateId, id, axes, { actorSystem })
        taggedDays += 1
      } catch (err) {
        if (!isFrozenOnEndedError(err)) throw err
        keptOnEnded += 1
      }
    }
    let taggedM365 = 0
    for (const id of [...m365].sort()) {
      // why(invariant): m365State was read under the session lock above, so a decision made elsewhere in the meantime is still visible here.
      if (body.only_undecided && m365State.get(id)) {
        skippedDecided += 1
        continue
      }
      try {
        await tagM365SessionTx(tx, teammateId, id, axes, { actorSystem })
        taggedM365 += 1
      } catch (err) {
        if (!isFrozenOnEndedError(err)) throw err
        keptOnEnded += 1
      }
    }
    return {
      action: 'tag',
      sessions: taggedSessions,
      unaccounted: taggedDays,
      ...(m365.length > 0 ? { m365_sessions: taggedM365 } : {}),
      total: taggedSessions + taggedDays + taggedM365,
      kept_on_ended: keptOnEnded,
      ...(body.only_undecided ? { skipped_decided: skippedDecided } : {}),
    }
  }

  await assertSelectionNotArchived(tx, teammateId, { sessions, unaccounted, m365 })

  let keptOnEnded = 0
  let appliedSessions = sessions
  let appliedDays = unaccounted
  let appliedM365 = m365

  if (body.action === 'dismiss') {
    if (sessions.length > 0) {
      const tagged = await tx.execute<{ k: string }>(sql`
        SELECT claude_session_id AS k FROM session_assignment
         WHERE teammate_id = ${teammateId}::uuid
           AND claude_session_id IN (${inList(sessions)})
           AND (project_id IS NOT NULL OR activity IS NOT NULL)
      `)
      const taggedIds = [...tagged].map((r) => r.k)
      if (taggedIds.length > 0) conflictAlreadyTagged('session', taggedIds)

      const frozen = new Set(await sessionsWhollyOnEnded(tx, teammateId, sessions))
      keptOnEnded += frozen.size
      appliedSessions = sessions.filter((s) => !frozen.has(s))
      if (appliedSessions.length > 0) {
        const values = sql.join(
          appliedSessions.map((s) => sql`(${s})`),
          sql`, `,
        )
        const snapshotExpr = unallocatedConversationSpendExpr(sql.raw('v.sid'), sql`${teammateId}::uuid`)
        await tx.execute(sql`
          INSERT INTO session_assignment (claude_session_id, teammate_id, dismissed_at, dismissed_cost_usd, source)
          SELECT v.sid, ${teammateId}::uuid, now(), ${snapshotExpr}, 'manual'
            FROM (VALUES ${values}) AS v(sid)
          ON CONFLICT (claude_session_id, teammate_id) DO UPDATE SET
            dismissed_at = now(), dismissed_cost_usd = EXCLUDED.dismissed_cost_usd,
            no_project = false
        `)
        keptOnEnded += await markSessionsNotOnProject(tx, teammateId, appliedSessions)
      }
    }
    if (unaccounted.length > 0) {
      const taggedIds = unaccounted.filter((id) => dayState.get(id))
      if (taggedIds.length > 0) conflictAlreadyTagged('day', taggedIds)

      const frozen = new Set(await daysOnEnded(tx, teammateId, unaccounted))
      keptOnEnded += frozen.size
      appliedDays = unaccounted.filter((id) => !frozen.has(id))
      if (appliedDays.length > 0) {
        await tx.execute(sql`
          UPDATE unaccounted_usage SET dismissed_at = now(), dismissed_cost_usd = cost_usd
           WHERE teammate_id = ${teammateId}::uuid AND id IN (${inList(appliedDays)})
        `)
        await markDaysNotOnProject(tx, teammateId, appliedDays)
      }
    }
    if (m365.length > 0) {
      const taggedIds = m365.filter((id) => m365State.get(id))
      if (taggedIds.length > 0) conflictAlreadyTagged('m365-session', taggedIds)
      const frozen = new Set(await m365SessionsOnEnded(tx, teammateId, m365))
      keptOnEnded += frozen.size
      appliedM365 = m365.filter((id) => !frozen.has(id))
      await dismissM365Sessions(tx, teammateId, appliedM365)
    }
  } else {
    if (sessions.length > 0) {
      const restored = await tx.execute<{ k: string }>(sql`
        DELETE FROM session_assignment
         WHERE teammate_id = ${teammateId}::uuid
           AND claude_session_id IN (${inList(sessions)})
           AND dismissed_at IS NOT NULL
        RETURNING claude_session_id AS k
      `)
      await releaseSessionsToLadder(
        tx,
        teammateId,
        [...restored].map((r) => r.k),
      )
    }
    if (unaccounted.length > 0) {
      const restored = await tx.execute<{ id: string }>(sql`
        UPDATE unaccounted_usage SET dismissed_at = NULL, dismissed_cost_usd = NULL
         WHERE teammate_id = ${teammateId}::uuid AND id IN (${inList(unaccounted)})
           AND dismissed_at IS NOT NULL
        RETURNING id::text AS id
      `)
      await releaseDaysToLadder(
        tx,
        teammateId,
        [...restored].map((r) => r.id),
      )
    }
    if (m365.length > 0) await restoreM365Sessions(tx, teammateId, m365)
  }

  if (appliedSessions.length + appliedDays.length + appliedM365.length > 0) {
    await recordAuditEvent(tx, {
      eventType: body.action === 'dismiss' ? 'worklist-dismissed' : 'worklist-restored',
      actorTeammateId: teammateId,
      actorSystem,
      subjectKind: 'worklist',
      subjectId: null,
      payload: {
        sessions: appliedSessions,
        unaccounted: appliedDays,
        session_count: appliedSessions.length,
        unaccounted_count: appliedDays.length,
        ...(m365.length > 0 ? { m365_sessions: appliedM365, m365_session_count: appliedM365.length } : {}),
        ...(keptOnEnded > 0 ? { kept_on_ended: keptOnEnded } : {}),
      },
    })
  }

  return {
    action: body.action,
    sessions: appliedSessions.length,
    unaccounted: appliedDays.length,
    ...(m365.length > 0 ? { m365_sessions: appliedM365.length } : {}),
    total: appliedSessions.length + appliedDays.length + appliedM365.length,
    kept_on_ended: keptOnEnded,
  }
}
