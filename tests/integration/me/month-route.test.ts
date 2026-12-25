// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import { resolveRollupCoverage } from '../../../server/usage/rollup-gate'
import { spendFirstDayEver } from '../../../server/usage/spend'
import type { Session } from '../../../server/utils/auth'
import monthGet from '../../../server/api/v1/me/month.get'
import monthsGet from '../../../server/api/v1/me/months.get'
import type { MyMonthResponse, MyMonthsResponse } from '../../../shared/schemas/my-month'

let t: TestDb
let region = ''
let unit = ''
const who: Record<'a' | 'b' | 'fresh' | 'none', string> = { a: '', b: '', fresh: '', none: '' }
let project = ''

const now = new Date()
const TODAY = now.toISOString().slice(0, 10)
const monthBack = (n: number): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)).toISOString().slice(0, 7)
const CURRENT = monthBack(0)
const LAST = monthBack(1)
const BEFORE = monthBack(2)

const session = (key: keyof typeof who): Session =>
  ({ teammateId: who[key], email: `${key}@mm.test`, displayName: key, role: 'developer', regionId: region, orgPath: 'mm', issuedAt: new Date().toISOString() }) as Session

const get = async (key: keyof typeof who, month?: string) =>
  (await monthGet(routeEvent({ method: 'GET', session: session(key), ...(month ? { query: { month } } : {}) }))) as MyMonthResponse

const total = (r: MyMonthResponse): number => Math.round(r.cube.cells.reduce((a, c) => a + c[6], 0) * 100) / 100

async function fill(key: keyof typeof who, day: string, usd: string): Promise<void> {
  await t.db.insert(schema.unaccountedUsage).values({ teammateId: who[key], regionId: region, orgUnitId: unit, day, tool: 'claude-code', surface: 'interactive', costUsd: usd, tokens: 10n, projectId: project, projectBasis: 'person-tag' })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'mm', displayName: 'MM' }).returning()
  region = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: region, path: 'mm', code: 'mm-bu', displayName: 'MM', unitType: 'bu', isCostOwningUnit: true }).returning()
  unit = ou!.id
  for (const k of ['a', 'b', 'fresh', 'none'] as const) {
    const [p] = await t.db.insert(schema.teammate).values({ entraOid: `oid-mm-${k}`, email: `${k}@mm.test`, regionId: region, orgUnitId: unit }).returning()
    who[k] = p!.id
  }
  const [p] = await t.db.insert(schema.project).values({ code: 'MM-1', codeHash: 'h-mm-1', displayName: 'Month one', type: 'billable', regionId: region, costOwningUnitId: unit }).returning()
  project = p!.id
  await fill('a', `${BEFORE}-03`, '3')
  await fill('a', `${LAST}-05`, '5')
  await fill('a', `${LAST}-20`, '20')
  await fill('a', `${CURRENT}-01`, '7')
  await fill('b', `${LAST}-05`, '100')
  await buildUsageRollup(t.db)
  const instance = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({ instanceId: instance, principalOid: 'oid-mm-fresh', teammateId: who.fresh, tool: 'claude-code', projectCodeHash: 'h-mm-1', rawProjectCode: 'MM-1', sessionTokenHash: `tok-${instance}`, tsStart: new Date(`${TODAY}T00:00:00Z`), regionId: region, orgUnitId: unit })
  await t.db.insert(schema.attributionRecord).values({ instanceId: instance, claudeSessionId: 'conv-fresh', teammateId: who.fresh, regionId: region, orgUnitId: unit, tool: 'claude-code', model: 'claude-fable-5', tokenType: 'output', tokens: 1n, costUsd: '1.5', fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${TODAY}T00:00:00.000Z`), sourceRunId: randomUUID() })
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

describe('GET /api/v1/me/month', () => {
  it('answers the current month by default, with the month before beside it', async () => {
    const r = await get('a')
    expect(r.month).toBe(CURRENT)
    expect(r.is_current).toBe(true)
    expect(r.today).toBe(TODAY)
    expect(r.cube.points[0]).toBe(`${CURRENT}-01`)
    expect(r.cube.points.at(-1)).toBe(TODAY)
    expect(total(r)).toBe(7)
    expect(r.first_month).toBe(BEFORE)
    expect(r.previous?.month).toBe(LAST)
    expect(r.previous?.days[4]).toBe(5)
    expect(r.previous?.days.reduce((a, b) => a + b, 0)).toBe(25)
    expect(r.previous?.at_least).toBe(false)
  })

  it('a past month returns its own days, not the last thirty', async () => {
    const r = await get('a', LAST)
    expect(r.is_current).toBe(false)
    expect(r.cube.partial).toBeNull()
    expect(r.cube.points[0]).toBe(`${LAST}-01`)
    expect(r.cube.points.every((p) => p.startsWith(LAST))).toBe(true)
    expect(r.cube.points.length).toBe(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate())
    expect(total(r)).toBe(25)
    expect(r.previous?.month).toBe(BEFORE)
    expect(r.previous?.days.reduce((a, b) => a + b, 0)).toBe(3)
  })

  it('has no previous month before the first one, and names a first month for usage that started today', async () => {
    expect((await get('a', BEFORE)).previous).toBeNull()
    const fresh = await get('fresh')
    expect(fresh.first_month).toBe(CURRENT)
    expect(fresh.previous).toBeNull()
    const none = await get('none')
    expect(none.first_month).toBeNull()
    expect(none.cube.cells).toEqual([])
  })

  it('names the first month from the ledger when the rollup is current for the months read and holds nothing', async () => {
    await t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'wide-through', ${TODAY}), ('usage-rollup', 'wide-days', '62')
      ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
    const coverage = await resolveRollupCoverage(t.db as never, new Date().toISOString(), who.fresh)
    expect(coverage, 'the rollup must be trusted, or this proves nothing').not.toBeNull()
    try {
      expect((await get('fresh', LAST)).first_month).toBe(CURRENT)
    } finally {
      await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    }
  })

  it('finds an earlier day a source holds and the rollup has not taken in', async () => {
    const day = `${monthBack(5)}-09`
    expect(await spendFirstDayEver(t.db as never, who.b, new Date().toISOString())).toBe(`${LAST}-05`)
    await fill('b', day, '1')
    try {
      expect(await spendFirstDayEver(t.db as never, who.b, new Date().toISOString())).toBe(day)
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${who.b}::uuid AND day = ${day}::date`
    }
  })

  it('reads only the signed-in person', async () => {
    expect(total(await get('b', LAST))).toBe(100)
  })

  it('refuses a month that has not started and a month that is not one', async () => {
    await expect(get('a', monthBack(-1))).rejects.toMatchObject({ statusCode: 400 })
    await expect(get('a', '2026-13')).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('GET /api/v1/me/months', () => {
  const months = async (key: keyof typeof who) =>
    (await monthsGet(routeEvent({ method: 'GET', session: session(key) }))) as MyMonthsResponse
  const perMonth = (r: MyMonthsResponse) =>
    r.cube.points.map((_, i) => r.cube.cells.filter((c) => c[0] === i).reduce((a, c) => a + c[6], 0))

  it('gives one point per month from the first to the current, adding up to each month’s own read', async () => {
    const r = await months('a')
    expect(r.today).toBe(TODAY)
    expect(r.cube.axis).toBe('month')
    expect(r.cube.points).toEqual([BEFORE, LAST, CURRENT])
    expect(perMonth(r)).toEqual([3, 25, 7])
    expect(r.cube.partial).toBe(CURRENT)
  })

  it('answers the current month for a person with nothing earlier', async () => {
    const fresh = await months('fresh')
    expect(fresh.cube.points).toEqual([CURRENT])
    expect(perMonth(fresh)).toEqual([1.5])
    expect((await months('none')).cube.cells).toEqual([])
  })

  it('keeps at most 24 months', async () => {
    await fill('b', `${monthBack(30)}-02`, '9')
    await buildUsageRollup(t.db)
    const r = await months('b')
    expect(r.cube.points).toHaveLength(24)
    expect(r.cube.points[0]).toBe(monthBack(23))
    expect(perMonth(r).reduce((a, b) => a + b, 0)).toBe(100)
  })
})

describe('with a daily rollup that was never built', () => {
  beforeAll(async () => {
    await t.client`DELETE FROM usage_rollup_daily`
    await t.client`DELETE FROM usage_rollup_slice`
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`
  })

  it('still lists every month the person has usage in, read from the ledger', async () => {
    const r = (await monthsGet(routeEvent({ method: 'GET', session: session('a') }))) as MyMonthsResponse
    expect(r.cube.points).toEqual([BEFORE, LAST, CURRENT])
    expect(r.cube.points.map((_, i) => r.cube.cells.filter((c) => c[0] === i).reduce((n, c) => n + c[6], 0))).toEqual([3, 25, 7])
  })

  it('still names the first month, when it is before the two the page reads', async () => {
    const r = await get('a')
    expect(r.first_month).toBe(BEFORE)
    expect(total(r)).toBe(7)
  })
})
