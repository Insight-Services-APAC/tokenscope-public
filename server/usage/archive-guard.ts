import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { conversationKeysMatchSql } from '../db/conversation-key'
import { projectLastDaySql } from '../projects/end-date'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const ARCHIVED_TYPE = 'https://tokenscope.example.com/errors/archived-day'

// why(invariant): lock order is the archive floor row first, then everything else. A writer that changes how an archived day resolves calls lockArchiveFloor before its first row lock or write, taking the row FOR SHARE until it commits; the retirement takes the same row FOR UPDATE before any table lock, so a writer that holds it is waited for and the retirement then proves the committed state, and a writer that arrives later waits and, in READ COMMITTED, reads the new floor. Nothing waits on a lock the other holds, so neither side can deadlock the other. The 409 protects the person's expectation that a change took effect, not the archived figures.
export async function lockArchiveFloor(tx: Tx): Promise<string | null> {
  const [row] = [
    ...(await tx.execute<{ floor: string | null }>(sql`
      SELECT archived_through::text AS floor FROM provider_usage_archive_state WHERE id = 'singleton' FOR SHARE`)),
  ]
  return row?.floor ?? null
}

export async function assertDaysNotArchived(tx: Tx, days: readonly (string | null | undefined)[]): Promise<void> {
  const real = days.filter((d): d is string => typeof d === 'string' && d.length > 0)
  if (real.length === 0) return
  const floor = await lockArchiveFloor(tx)
  if (floor === null) return
  const archived = real.map((d) => d.slice(0, 10)).filter((d) => d < floor).sort()
  if (archived.length === 0) return
  throw createError({
    statusCode: 409,
    statusMessage: 'This day is archived',
    data: {
      type: ARCHIVED_TYPE,
      title: 'This day is archived',
      status: 409,
      detail: `This day is archived; its project can no longer change (${archived[0]}${archived.length > 1 ? ` and ${archived.length - 1} more` : ''}). Nothing was changed.`,
      archived_through: floor,
    },
  })
}

export interface WorklistSelection {
  sessions: readonly string[]
  unaccounted: readonly string[]
  m365: readonly string[]
}

// why(invariant): a bulk dismiss or restore changes how the days of each selected item resolve, so the days are read from the items themselves and checked as one set.
export async function assertSelectionNotArchived(tx: Tx, teammateId: string, sel: WorklistSelection): Promise<void> {
  const days: string[] = []
  if (sel.unaccounted.length > 0) {
    const rows = await tx.execute<{ day: string }>(sql`
      SELECT DISTINCT day::text AS day FROM unaccounted_usage
       WHERE teammate_id = ${teammateId}::uuid AND id = ANY(${sql.param([...sel.unaccounted])}::text[]::uuid[])`)
    days.push(...[...rows].map((r) => r.day))
  }
  if (sel.m365.length > 0) {
    const rows = await tx.execute<{ day: string }>(sql`
      SELECT DISTINCT day::text AS day FROM m365_session
       WHERE teammate_id = ${teammateId}::uuid AND id = ANY(${sql.param([...sel.m365])}::text[]::uuid[])`)
    days.push(...[...rows].map((r) => r.day))
  }
  if (sel.sessions.length > 0) days.push(...(await sessionDays(tx, teammateId, sel.sessions)))
  await assertDaysNotArchived(tx, days)
}

export async function sessionDays(tx: Tx, teammateId: string, keys: readonly string[]): Promise<string[]> {
  const rows = await tx.execute<{ day: string }>(sql`
    SELECT DISTINCT (ar.ts_event AT TIME ZONE 'UTC')::date::text AS day
      FROM attribution_record ar
     WHERE ar.teammate_id = ${teammateId}::uuid AND ${conversationKeysMatchSql(keys)}`)
  return [...rows].map((r) => r.day)
}

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10)

// why(invariant): end_date is exclusive, so a change from one end to another moves only the days after the earlier end's last day, up to the later one's (an open end counts as no limit); the first of those days is the one checked, and an unchanged last day checks nothing.
export async function assertEndDateChangeNotArchived(tx: Tx, projectId: string, newEnd: string | null): Promise<void> {
  const floor = await lockArchiveFloor(tx)
  const [row] = [
    ...(await tx.execute<{ old: string | null; next: string | null }>(sql`
      SELECT (SELECT ${projectLastDaySql(sql`end_date`)} FROM project WHERE id = ${projectId}::uuid)::text AS old,
             ${projectLastDaySql(sql`${newEnd}::timestamptz`)}::text AS next`)),
  ]
  const old = row?.old ?? null
  const next = row?.next ?? null
  if (old === next || floor === null) return
  const lo = old === null ? next! : next === null ? old : old < next ? old : next
  await assertDaysNotArchived(tx, [nextDay(lo)])
}
