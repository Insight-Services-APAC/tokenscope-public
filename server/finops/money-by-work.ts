import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { FINOPS_MIN_GROUP } from '../../shared/finops/levers'
import type { MoneyByWorkBody, MoneyRow, MoneyRowKey } from '../../shared/finops/work-kinds'
import type { ServerClock } from '../../shared/reports/clock'
import { clampedUsage, currentPlacementTeammates, wholeCompanyUsage } from '../reporting/engine/scope'
import { spendByWorkKind, type PersonWorkSpend } from '../usage/spend'
import { latestLeverDay, namedPeopleOn } from './opportunities'
import { leverWindow } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

// why(rbac): one person can be in several kinds of work, so the folded row is held to five different people, not to a sum of the kinds' counts. With names off, kinds under the minimum fold together and the smallest shown kind joins them until the row holds enough.
export function moneyRows(spend: readonly PersonWorkSpend[], namedPeople: boolean): MoneyRow[] {
  const kinds = new Map<MoneyRowKey, { usd: number; people: Set<string> }>()
  for (const s of spend) {
    const key = s.kind ?? 'unsplit'
    const k = kinds.get(key) ?? { usd: 0, people: new Set<string>() }
    k.usd += s.usd
    k.people.add(s.teammateId)
    kinds.set(key, k)
  }
  const small = { usd: 0, people: new Set<string>() }
  if (!namedPeople) {
    const bySize = [...kinds].sort((a, b) => a[1].people.size - b[1].people.size || a[0].localeCompare(b[0]))
    for (const [key, k] of bySize) {
      const enough = small.people.size === 0 || small.people.size >= FINOPS_MIN_GROUP
      if (k.people.size >= FINOPS_MIN_GROUP && enough) break
      small.usd += k.usd
      for (const p of k.people) small.people.add(p)
      kinds.delete(key)
    }
  }
  const last = (key: MoneyRowKey) => (key === 'unsplit' ? 1 : 0)
  const rows = [...kinds]
    .map(([key, k]): MoneyRow => ({ key, usd: k.usd, people: k.people.size }))
    .sort((a, b) => last(a.key) - last(b.key) || b.usd - a.usd)
  if (small.people.size > 0) rows.push({ key: 'small', usd: small.usd, people: small.people.size })
  return rows
}

// why(invariant): the window is the levers' own 28 settled days, so the panel and the savings under it describe the same days; a region is the people placed there now, and an enrolment stand-in with an unverified email is left out, as the levers count them.
export async function moneyByWork(db: Db, clock: ServerClock, regionId: string | null): Promise<MoneyByWorkBody> {
  const leverDay = await latestLeverDay(db, clock.settledThrough)
  if (!leverDay) return { leverDay: null, usd: 0, people: 0, rows: [] }
  const namedPeople = await namedPeopleOn(db)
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
    rows: moneyRows(spend, namedPeople),
  }
}
