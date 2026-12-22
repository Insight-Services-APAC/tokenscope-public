// why(invariant): the figures a summary mail opens with come from the readers Home and My projects use (getMyUsage, loadMyProjectCards), never from a second calculation, so the mail and the screens cannot disagree about the same person.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { resolveServerClock, utcDayOfMonth } from '../../../shared/reports/clock'
import { getMyUsage } from '../../utils/me-queries'
import { resolveRollupGate } from '../../usage/rollup-gate'
import { loadMyProjectCards } from '../../usage/my-project-cards'
import { UNPRICED_USAGE_NOTE } from '../../../shared/usage/openai-surface'
import { momPaceWindow } from '../../reporting/params'
import { monthRangeUtc, monthKeyUtc, monthStartIso } from '../../utils/period'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface FigureProject {
  code: string
  name: string
  spentUsd: number
  budgetUsd: number | null
  // why(invariant): set when part of the project's dollars is not priced yet, so the line says "at least" and gives no pace.
  incomplete: string | null
  exhaustsOn: string | null
}

export interface ReaderFigures {
  month: string
  spendUsd: number
  lastMonthUsd: number | null
  untaggedUsd: number
  projects: FigureProject[]
}

// why(invariant): both months are settled-day windows (no still-filling day): this month through yesterday UTC against the first N days of last month, N = yesterday's UTC day of month capped at last month's length, the window the Usage page uses for its pace. The returned instant is the last millisecond of the last-month window, so it stays inside last month.
export function lastMonthSameDaysSettled(settledThrough: string): Date {
  const day = new Date(`${settledThrough}T00:00:00.000Z`)
  const w = momPaceWindow(monthRangeUtc(monthKeyUtc(day)), day)
  return new Date(Date.parse(w.endIso) - 1)
}

// why(invariant): a month's usage is what the Home hero adds up: dollars on projects plus dollars on no project.
const totalOf = (u: Awaited<ReturnType<typeof getMyUsage>>) => Number(u.total_cost_usd) + Number(u.unallocated.total_cost_usd)

async function spendAt(tx: Tx, teammateId: string, at: Date) {
  const window = { startIso: monthStartIso(at), endIso: at.toISOString() }
  const gate = await resolveRollupGate(tx, window, at.toISOString(), teammateId)
  return getMyUsage(tx, teammateId, at, gate)
}

export async function loadReaderFigures(tx: Tx, teammateId: string, now: Date): Promise<ReaderFigures> {
  const clock = resolveServerClock(now)
  // why(invariant): on the 1st no day of this month has settled, so there is nothing to total or compare yet.
  const hasSettledDay = utcDayOfMonth(clock.today) > 1
  const usage = hasSettledDay ? await spendAt(tx, teammateId, new Date(`${clock.today}T00:00:00.000Z`)) : null
  const before = hasSettledDay ? await spendAt(tx, teammateId, lastMonthSameDaysSettled(clock.settledThrough)) : null
  const lastMonth = before ? totalOf(before) : 0

  // why(rbac): a project line is for the person who runs it, so only projects where the reader is a current manager.
  const managed = new Set(
    [
      ...(await tx.execute<{ id: string }>(sql`
        SELECT DISTINCT pa.project_id::text AS id FROM project_assignment pa
         WHERE pa.teammate_id = ${teammateId}::uuid AND pa.role = 'manager' AND pa.effective @> ${now.toISOString()}::timestamptz`)),
    ].map((r) => r.id),
  )
  const projects: FigureProject[] = []
  if (managed.size > 0) {
    const cards = await loadMyProjectCards(tx, { teammateId, clock, period: 'current' })
    for (const c of cards.projects) {
      if (!managed.has(c.id) || c.ended) continue
      const budget = Number(c.allocation_usd)
      projects.push({
        code: c.code,
        name: c.display_name,
        spentUsd: Number(c.mtd_cost_usd),
        budgetUsd: budget > 0 ? budget : null,
        incomplete: c.dollars_incomplete ?? (c.lower_bound ? UNPRICED_USAGE_NOTE : null),
        exhaustsOn: c.projected_exhaustion_date ?? null,
      })
    }
  }
  return {
    month: clock.today.slice(0, 7),
    spendUsd: usage ? totalOf(usage) : 0,
    lastMonthUsd: lastMonth > 0 ? lastMonth : null,
    untaggedUsd: usage ? Number(usage.unallocated.untagged_cost_usd) : 0,
    projects,
  }
}
