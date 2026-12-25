import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql, type SQL } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { clearUnseen, notify, reportCondition, startRun } from '../alerts'
import {
  assertPreviewStillOn,
  previewRunToken,
  PreviewSwitchedOffError,
  type PreviewRunToken,
} from '../db/preview-features'
import { assignmentRecipients } from '../assignments/authority'
import { assignmentLine, confirmKey, lapseAssignment } from '../assignments/service'
import { END_NOTICE_DAYS } from '../../shared/schemas/usage-assignment'
import { projectLastDaySql } from '../projects/end-date'

type Db = PostgresJsDatabase<typeof schema>

export const MAX_LAPSES_PER_RUN = 200

export interface UsageAssignmentsResult {
  lapsed: number
  confirmDue: number
  confirmCleared: number
  endNotices: number
  skipped?: 'switch-off'
}

interface ConfirmRow extends Record<string, unknown> {
  id: string
  created_by: string
  from_day: string
  projects: string[] | null
}

interface EndingRow extends ConfirmRow {
  to_day: string | null
  ends_on: string
  ending_project: string | null
}

const href = (id: string) => `/assignments?id=${id}`

const PROJECT_NAMES = sql`(
  SELECT array_agg(p.display_name ORDER BY s.pct DESC, p.display_name)
    FROM usage_assignment_share s JOIN project p ON p.id = s.project_id
   WHERE s.assignment_id = a.id)`

async function lapseDue(db: Db, at: string, token: PreviewRunToken, result: UsageAssignmentsResult): Promise<void> {
  const due = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM usage_assignment
     WHERE status = 'waiting' AND lapse_at IS NOT NULL AND lapse_at <= ${at}::timestamptz
     ORDER BY lapse_at, id
     LIMIT ${MAX_LAPSES_PER_RUN}`)
  const failed: string[] = []
  for (const { id } of due) {
    try {
      const done = await inSwitchLockedTx(db, async (tx) => {
        const lapsed = await lapseAssignment(tx, id, at)
        await assertPreviewStillOn(tx, token)
        return lapsed
      })
      if (done) result.lapsed += 1
    } catch (err) {
      if (err instanceof PreviewSwitchedOffError) throw err
      failed.push(`${id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (failed.length > 0) {
    throw new Error(
      `usage-assignments: ${failed.length} of ${[...due].length} lapses failed (${result.lapsed} done). ${failed.slice(0, 3).join('; ')}`,
    )
  }
}

const SWITCH_LOCK_FIRST = sql`SELECT usage_switch_lock()`

async function inSwitchLockedTx<T>(db: Db, work: (tx: Db) => Promise<T>): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute(SWITCH_LOCK_FIRST)
    return await work(tx as unknown as Db)
  })
}

async function askToConfirm(db: Db, at: string, today: string, token: PreviewRunToken, result: UsageAssignmentsResult): Promise<void> {
  const runStarted = await startRun(db)
  const OPEN_AND_DUE = sql`a.status = 'active' AND a.replaces_id IS NULL AND a.to_day IS NULL
       AND a.confirm_due IS NOT NULL AND a.confirm_due <= ${today}::date`
  const { due, cleared } = await inSwitchLockedTx(db, async (tx) => {
    await tx.execute(sql`SELECT a.id FROM usage_assignment a WHERE ${OPEN_AND_DUE} ORDER BY a.id FOR UPDATE`)
    const due = [
      ...(await tx.execute<ConfirmRow>(sql`
        SELECT a.id::text AS id, a.created_by::text AS created_by, a.from_day::text AS from_day,
               ${PROJECT_NAMES} AS projects
          FROM usage_assignment a
         WHERE ${OPEN_AND_DUE}
           AND EXISTS (SELECT 1 FROM usage_assignment_share s JOIN project p ON p.id = s.project_id
                        WHERE s.assignment_id = a.id AND (p.end_date IS NULL OR p.end_date > ${at}::timestamptz))
         ORDER BY a.confirm_due, a.id`)),
    ]
    for (const a of due) {
      const { assignerActs, ids } = await assignmentRecipients(tx, { ...a, status: 'active' })
      for (const to of ids) {
        await reportCondition(
          tx,
          'assignment-confirm',
          { key: confirmKey(a.id, assignerActs ? null : to), teammateId: to },
          { line: `Still needed? ${assignmentLine(a.projects ?? [], a.from_day, null)}, no end date`, href: href(a.id) },
        )
      }
    }
    const cleared = await clearUnseen(tx, 'assignment-confirm', runStarted)
    await assertPreviewStillOn(tx, token)
    return { due, cleared }
  })
  result.confirmDue = due.length
  result.confirmCleared = cleared
}

function endingSql(today: string, only: string | null): SQL {
  return sql`
    SELECT a.id::text AS id, a.created_by::text AS created_by, a.from_day::text AS from_day,
           a.to_day::text AS to_day, e.day::text AS ends_on, e.project AS ending_project,
           ${PROJECT_NAMES} AS projects
      FROM usage_assignment a
     CROSS JOIN LATERAL (
       SELECT d.day, d.project FROM (
         SELECT a.to_day AS day, NULL::text AS project WHERE a.to_day IS NOT NULL
         UNION ALL
         SELECT ${projectLastDaySql(sql`p.end_date`)}, p.display_name
           FROM usage_assignment_share s JOIN project p ON p.id = s.project_id
          WHERE s.assignment_id = a.id AND p.end_date IS NOT NULL
       ) d
        WHERE d.day >= ${today}::date AND (a.to_day IS NULL OR d.day <= a.to_day)
        ORDER BY d.day, d.project NULLS FIRST
        LIMIT 1
     ) e
     WHERE a.status = 'active' AND a.replaces_id IS NULL
       AND ${only === null ? sql`TRUE` : sql`a.id = ${only}::uuid`}
       AND e.day <= ${today}::date + ${END_NOTICE_DAYS}::int
       AND a.end_notice_day IS DISTINCT FROM e.day
     ORDER BY e.day, a.id`
}

async function tellEndings(db: Db, at: string, today: string, token: PreviewRunToken, result: UsageAssignmentsResult): Promise<void> {
  const ending = await db.execute<EndingRow>(endingSql(today, null))
  for (const { id } of ending) {
    const done = await inSwitchLockedTx(db, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM usage_assignment WHERE id = ${id}::uuid FOR UPDATE`)
      const [a] = await tx.execute<EndingRow>(endingSql(today, id))
      if (!a) return false
      const what = assignmentLine(a.projects ?? [], a.from_day, a.to_day)
      const line =
        a.ending_project === null
          ? `Ends on ${a.ends_on}: ${what}`
          : `Stops counting towards ${a.ending_project} on ${a.ends_on}, when that project ends: ${what}`
      const { ids } = await assignmentRecipients(tx, { ...a, status: 'active' })
      if (ids.length === 0) return false
      for (const to of ids) {
        await notify(tx, 'assignment-ending', to, `assignment:${a.id}:ends:${a.ends_on}`, {
          line,
          href: href(a.id),
          ...(a.ending_project !== null ? { endingProject: a.ending_project } : {}),
        })
      }
      await tx.execute(sql`
        UPDATE usage_assignment SET end_notice_sent_at = ${at}::timestamptz, end_notice_day = ${a.ends_on}::date
         WHERE id = ${a.id}::uuid`)
      await assertPreviewStillOn(tx, token)
      return true
    })
    if (done) result.endNotices += 1
  }
}

export async function runUsageAssignments(db: Db, opts?: { now?: Date }): Promise<UsageAssignmentsResult> {
  const now = opts?.now ?? new Date()
  const at = now.toISOString()
  const today = at.slice(0, 10)
  const result: UsageAssignmentsResult = { lapsed: 0, confirmDue: 0, confirmCleared: 0, endNotices: 0 }
  const token = await previewRunToken(db, 'ai-budget')
  if (!token.on) return { ...result, skipped: 'switch-off' }
  try {
    await askToConfirm(db, at, today, token, result)
    await tellEndings(db, at, today, token, result)
    await lapseDue(db, at, token, result)
  } catch (err) {
    if (err instanceof PreviewSwitchedOffError) return { ...result, skipped: 'switch-off' }
    throw err
  }
  return result
}
