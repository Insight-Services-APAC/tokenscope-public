// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import myGet from '../../../server/api/v1/me/m365/index.get'
import balanceGet from '../../../server/api/v1/me/m365/balance.get'
import { ServiceBalanceRow } from '../../../server/azure/m365-cost'

const graph = vi.hoisted(() => ({ userServiceBalances: vi.fn() }))
vi.mock('../../../server/azure/m365-cost', async (orig) => ({ ...(await orig<object>()), ...graph }))

let t: TestDb
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const REGION = '9a1e0000-0000-4000-8000-0000000009a1'
const UNIT = '9a1e0000-0000-4000-8000-0000000009b1'
const ANNA = '9a1e0000-0000-4000-8000-0000000009c1'
const BO = '9a1e0000-0000-4000-8000-0000000009c2'
const PROJECT = '9a1e0000-0000-4000-8000-0000000009d1'
const S_BIG = '9a1e0000-0000-4000-8000-0000000009e1'
const S_SMALL = '9a1e0000-0000-4000-8000-0000000009e2'
const S_OVERRUN = '9a1e0000-0000-4000-8000-0000000009e3'
const S_BO = '9a1e0000-0000-4000-8000-0000000009e4'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}
const D1 = day(-5)
const D2 = day(-4)
const D3 = day(-3)
const D4 = day(-2)
const window = { from: D1, to: day(-1) }

const sess = (id: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: 'x', role: 'developer', regionId: REGION, orgPath: 'my.svc', issuedAt: new Date().toISOString() }) as Session

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

type Body = Awaited<ReturnType<typeof myGet>>
const my = (who = ANNA, query: Record<string, string> = window) => myGet(routeEvent({ method: 'GET', session: sess(who), query })) as Promise<Body>
type Bal = Awaited<ReturnType<typeof balanceGet>>
const bal = (who = ANNA) => balanceGet(routeEvent({ method: 'GET', session: sess(who) })) as Promise<Bal>

const ok = <T>(rows: T[]) => ({ kind: 'ok' as const, rows, duplicates: 0 })
const limited = (value: number) => ServiceBalanceRow.parse({
  serviceId: 'x',
  configuredPerUserLimit: { '@odata.type': '#microsoft.graph.limitedCostManagementQuantity', value, unit: 'copilotCredit' },
}).configuredPerUserLimit!

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'my', 'My')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type) VALUES (${UNIT}::uuid, ${REGION}::uuid, 'my.svc', 'my-svc', 'My unit', 'bu')`
  await c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at)
          VALUES (${ANNA}::uuid, 'oid-anna', 'anna@x.test', 'developer', ${REGION}::uuid, ${UNIT}::uuid, now()),
                 (${BO}::uuid, 'oid-bo', 'bo@x.test', 'developer', ${REGION}::uuid, ${UNIT}::uuid, now())`
  await c`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
          VALUES (${PROJECT}::uuid, 'MY-P', 'h-my-p', 'My project', 'billable', ${REGION}::uuid, ${UNIT}::uuid)`
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-00000000aaaa', 'Contoso')`
  await c`INSERT INTO m365_read_status (read, permission, checked_at, last_good_at) VALUES ('people', 'granted', now(), now())`
  await c`INSERT INTO m365_user_day (day, state) VALUES (${D1}::date, 'complete'), (${D2}::date, 'complete'), (${D3}::date, 'provisional'), (${D4}::date, 'missing')`
  await c`INSERT INTO m365_person_day (teammate_id, day, credits) VALUES
          (${ANNA}::uuid, ${D1}::date, 3000), (${ANNA}::uuid, ${D3}::date, 500), (${BO}::uuid, ${D1}::date, 9000)`
  await c`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun) VALUES
          (${ANNA}::uuid, ${D1}::date, 'done', 3000, ARRAY['oid-anna'], false),
          (${ANNA}::uuid, ${D3}::date, 'done', 500, ARRAY['oid-anna'], true)`
  await c`INSERT INTO m365_session (id, teammate_id, day, ms_row_id, credits, first_at, last_at, project_id, project_basis) VALUES
          (${S_BIG}::uuid, ${ANNA}::uuid, ${D1}::date, 'r1', 2600, ${`${D1}T09:00:00Z`}::timestamptz, ${`${D1}T10:30:00Z`}::timestamptz, ${PROJECT}::uuid, 'person-tag'),
          (${S_SMALL}::uuid, ${ANNA}::uuid, ${D1}::date, 'r2', 2500, NULL, NULL, NULL, NULL),
          (${S_OVERRUN}::uuid, ${ANNA}::uuid, ${D3}::date, 'r3', 4000, NULL, NULL, NULL, NULL),
          (${S_BO}::uuid, ${BO}::uuid, ${D1}::date, 'r4', 8000, NULL, NULL, NULL, NULL)`
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  vi.mocked(graph.userServiceBalances).mockReset()
  await t.client`DELETE FROM m365_balance_cache`
  await t.client`DELETE FROM m365_price`
})

describe('GET /api/v1/me/m365', () => {
  it('gives the caller credits, day states and their biggest kept sessions, never another person', async () => {
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', date_trunc('month', ${D1}::date - interval '1 month')::date, 0.01)`
    const b = await my()
    expect(b.coverage).toBe('per-person')
    expect(b.credits).toBe(3500)
    expect(b.usd).toBeCloseTo(35, 6)
    expect(b.unpricedMonths).toEqual([])
    const byDay = new Map(b.days.map((d) => [d.day, d]))
    expect(byDay.get(D1)).toEqual({ day: D1, state: 'complete', credits: 3000 })
    expect(byDay.get(D2)).toEqual({ day: D2, state: 'complete', credits: 0 })
    expect(byDay.get(D3)).toEqual({ day: D3, state: 'filling', credits: 500 })
    expect(byDay.get(D4)).toEqual({ day: D4, state: 'missing', credits: null })
    expect(b.days.at(-1)!.day).toBe(day(-1))
    expect(b.sessions.map((s) => s.id)).toEqual([S_BIG, S_SMALL])
    expect(b.sessionCount).toBe(2)
    expect(b.sessions[0]).toMatchObject({ projectCode: 'MY-P', credits: 2600, firstAt: `${D1}T09:00:00Z`, lastAt: `${D1}T10:30:00Z` })
    expect(b.sessions[0]!.usd).toBeCloseTo(26, 6)
    expect(b.sessions[1]).toMatchObject({ firstAt: null, lastAt: null, projectCode: null, noProject: false })
  })

  it('says the dollars are incomplete when a month with credits has no price', async () => {
    const b = await my()
    expect(b.usd).toBeNull()
    expect(b.unpricedMonths).toEqual([...new Set([D1.slice(0, 7), D3.slice(0, 7)])].sort())
    expect(b.sessions[0]!.usd).toBeNull()
  })

  it('is the whole-company line when the per-person read is not granted', async () => {
    await t.client`UPDATE m365_read_status SET permission = 'missing' WHERE read = 'people'`
    try {
      const b = await my()
      expect(b.coverage).toBe('company')
      expect(b.days).toEqual([])
      expect(b.sessions).toEqual([])
      expect(b.credits).toBe(0)
    } finally {
      await t.client`UPDATE m365_read_status SET permission = 'granted' WHERE read = 'people'`
    }
  })

  it('stays per person when the last read had a day that failed, and says which day is missing', async () => {
    await t.client`UPDATE m365_read_status SET permission = 'error', last_error = ${`${D4}: HTTP 500`} WHERE read = 'people'`
    try {
      const b = await my()
      expect(b.coverage).toBe('per-person')
      expect(b.credits).toBe(3500)
      expect(b.days.find((d) => d.day === D4)).toEqual({ day: D4, state: 'missing', credits: null })
    } finally {
      await t.client`UPDATE m365_read_status SET permission = 'granted', last_error = NULL WHERE read = 'people'`
    }
  })

  it('refuses a malformed window', async () => {
    expect(await status(my(ANNA, { month: '2026-13' }))).toBe(400)
  })
})

describe('GET /api/v1/me/m365/balance', () => {
  it("reads the caller's own limit once and keeps it 15 minutes", async () => {
    vi.mocked(graph.userServiceBalances).mockResolvedValue(
      ok([
        { serviceId: 'copilot-chat', configuredPerUserLimit: limited(5000), consumedQuantity: 4200, remainingQuantity: limited(800), isConsumptionAllowed: true },
        { serviceId: 'agents', configuredPerUserLimit: limited(8000), consumedQuantity: 100, remainingQuantity: limited(7900), isConsumptionAllowed: true },
      ]),
    )
    const b = await bal()
    expect(b).toMatchObject({ state: 'ok', limit: { value: 5000, consumed: 4200, remaining: 800, serviceId: 'copilot-chat' }, stopped: false })
    expect(graph.userServiceBalances).toHaveBeenCalledWith('oid-anna')
    const again = await bal()
    expect(again).toMatchObject({ state: 'ok', limit: { value: 5000 } })
    expect(graph.userServiceBalances).toHaveBeenCalledTimes(1)
  })

  it('asks with the mapped Microsoft id when the person has one', async () => {
    await t.client`INSERT INTO m365_person_map (ms_user_id, teammate_id) VALUES ('ms-bo-1', ${BO}::uuid)`
    vi.mocked(graph.userServiceBalances).mockResolvedValue(ok([]))
    const b = await bal(BO)
    expect(graph.userServiceBalances).toHaveBeenCalledWith('ms-bo-1')
    expect(b).toMatchObject({ state: 'ok', limit: null })
  })

  it('says a refused read, and does not keep a throttled one', async () => {
    vi.mocked(graph.userServiceBalances).mockResolvedValueOnce({ kind: 'throttled', retryAfterMs: 1000 })
    expect(await bal()).toMatchObject({ state: 'failed' })
    vi.mocked(graph.userServiceBalances).mockResolvedValueOnce({ kind: 'denied', status: 403 })
    expect(await bal()).toMatchObject({ state: 'denied' })
    expect(graph.userServiceBalances).toHaveBeenCalledTimes(2)
    expect(await bal()).toMatchObject({ state: 'denied' })
    expect(graph.userServiceBalances).toHaveBeenCalledTimes(2)
  })
})

describe('switch off', () => {
  it('both routes are 404', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    try {
      expect(await status(my())).toBe(404)
      expect(await status(bal())).toBe(404)
      expect(graph.userServiceBalances).not.toHaveBeenCalled()
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    }
  })
})
