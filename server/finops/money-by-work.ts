import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { MoneyByWorkBody, MoneyRow, MoneyRowKey } from '../../shared/finops/work-kinds'
import type { ServerClock } from '../../shared/reports/clock'
import { clampedUsage, currentPlacementTeammates, wholeCompanyUsage } from '../reporting/engine/scope'
import { spendByWorkKind, type PersonWorkSpend } from '../usage/spend'
import { latestLeverDay } from './opportunities'
import { leverWindow } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

const floorOf = (unpriced: boolean) => (unpriced ? { lower_bound: true as const } : {})

// why(invariant): one person can be in several kinds of work, so each row counts its own different people and the counts are never added up.
export function moneyRows(spend: readonly PersonWorkSpend[]): MoneyRow[] {
  const kinds = new Map<MoneyRowKey, { usd: number; people: Set<string>; unpriced: boolean }>()
  for (const s of spend) {
    const key = s.kind ?? 'unsplit'
    const k = kinds.get(key) ?? { usd: 0, people: new Set<string>(), unpriced: false }
    k.usd += s.usd
    k.unpriced ||= s.unpriced
    k.people.add(s.teammateId)
    kinds.set(key, k)
  }
  const last = (key: MoneyRowKey) => (key === 'unsplit' ? 1 : 0)
  return [...kinds]
    .map(([key, k]): MoneyRow => ({ key, usd: k.usd, people: k.people.size, ...floorOf(k.unpriced) }))
    .sort((a, b) => last(a.key) - last(b.key) || b.usd - a.usd)
}

// why(invariant): the window is the levers' own 28 settled days, so the panel and the savings under it describe the same days; a region is the people placed there now, and an enrolment stand-in with an unverified email is left out, as the levers count them.
export async function moneyByWork(db: Db, clock: ServerClock, regionId: string | null): Promise<MoneyByWorkBody> {
  const leverDay = await latestLeverDay(db, clock.settledThrough)
  if (!leverDay) return { leverDay: null, usd: 0, people: 0, rows: [] }
  const { startIso, endIso } = leverWindow(leverDay)
  const clamp =
    regionId === null
      ? wholeCompanyUsage
      : clampedUsage(currentPlacementTeammates('u.teammate_id', (region) => sql`${sql.raw(region)} = ${regionId}::uuid`))
  const spend = await spendByWorkKind(db, {
    scope: { clamp, people: sql`NOT t.provisional`, gate: { settledThrough: leverDay, todayUtc: clock.today } },
    window: { startIso, endIso },
  })
  return {
    leverDay,
    usd: spend.reduce((a, s) => a + s.usd, 0),
    people: new Set(spend.map((s) => s.teammateId)).size,
    ...floorOf(spend.some((s) => s.unpriced)),
    rows: moneyRows(spend),
  }
}
