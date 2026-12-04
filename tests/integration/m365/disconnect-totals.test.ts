// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { buildUsageRollup } from '../helpers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import tenantPost from '../../../server/api/v1/m365/tenant.post'
import tenantDelete from '../../../server/api/v1/m365/tenant.delete'
import { getMyUsage } from '../../../server/utils/me-queries'
import { fetchCostCentreCards } from '../../../server/reporting/cost-centres'
import { requestM365Rebuild } from '../../../server/m365/people'
import { runBilledUnitRollup } from '../../../server/billed/billed-unit-writer'
import { withReportCache, memoizedScan, reportCacheStats, resetReportCache } from '../../../server/reporting/report-cache'
import { fetchProviderDayDetail } from '../../../server/usage/provider-day-detail'
import { proveMonth } from '../../../server/workers/archive-provider-lane'
import { comparePersonDays } from '../../../server/usage/provider-lane-probes'

let t: TestDb
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const TENANT = '9a1e0000-0000-4000-8000-0000000000a1'
const REGION_A = '9a1e0000-0000-4000-8000-0000000008a1'
const REGION_B = '9a1e0000-0000-4000-8000-0000000008a2'
const UNIT_A = '9a1e0000-0000-4000-8000-0000000008b1'
const UNIT_B = '9a1e0000-0000-4000-8000-0000000008b2'
const ANNA = '9a1e0000-0000-4000-8000-0000000008c1'
const BOB = '9a1e0000-0000-4000-8000-0000000008c2'
const ADMIN = '9a1e0000-0000-4000-8000-0000000008c3'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}
// why(invariant): the credit day is never the last of its month, so the day after it is a settled day of the same month
const D1 = day(-5).slice(0, 7) === day(-4).slice(0, 7) ? day(-5) : day(-6)
const AFTER_D1 = new Date(Date.parse(`${D1}T12:00:00Z`) + 86_400_000)
const window = { startIso: `${D1}T00:00:00.000Z`, endIso: `${day(-1)}T00:00:00.000Z` }
const unitA = { id: UNIT_A, code: 'da-a', displayName: 'Unit A', regionId: REGION_A, regionCode: 'da-a' }

const platform = (): Session =>
  ({ teammateId: ADMIN, email: 'da-admin@x.test', displayName: 'admin', role: 'platform-admin', regionId: REGION_A, orgPath: 'da-a.svc', issuedAt: new Date().toISOString() }) as Session
const disconnect = () => tenantDelete(routeEvent({ method: 'DELETE', session: platform() }))
const reconnect = () => tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: TENANT } }))

// why(provider): the month total My usage shows (projects plus unallocated), read the day after the credit day, which is settled by then
const myTotal = async () => {
  const u = await t.db.transaction((tx) => getMyUsage(tx as never, ANNA, AFTER_D1))
  return Number(u.total_cost_usd) + Number(u.unallocated.total_cost_usd)
}
const unitBurn = async (unit: typeof unitA) =>
  (await t.db.transaction((tx) => fetchCostCentreCards(tx as never, [unit], window, null, { copilotChargeback: false }))).cards[0]!.burnUsd

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES (${TENANT}, 'Fixture')`
  await c`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', ${`${D1.slice(0, 7)}-01`}::date - interval '1 month', 0.01)`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION_A}::uuid, 'da-a', 'A'), (${REGION_B}::uuid, 'da-b', 'B')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
          (${UNIT_A}::uuid, ${REGION_A}::uuid, 'da-a.svc', 'da-a', 'Unit A', 'bu', true),
          (${UNIT_B}::uuid, ${REGION_B}::uuid, 'da-b.svc', 'da-b', 'Unit B', 'bu', true)`
  await c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at) VALUES
          (${ANNA}::uuid, 'oid-da-anna', 'da-anna@x.test', 'developer', ${REGION_A}::uuid, ${UNIT_A}::uuid, now()),
          (${BOB}::uuid, 'oid-da-bob', 'da-bob@x.test', 'developer', ${REGION_B}::uuid, ${UNIT_B}::uuid, now()),
          (${ADMIN}::uuid, 'oid-da-admin', 'da-admin@x.test', 'platform-admin', ${REGION_A}::uuid, ${UNIT_A}::uuid, now())`
  await c`INSERT INTO m365_user_day (day, state) VALUES (${D1}::date, 'complete')`
  await c`INSERT INTO m365_person_day (teammate_id, day, credits, region_id, org_unit_id, cost_owning_unit_id) VALUES
          (${ANNA}::uuid, ${D1}::date, 5000, ${REGION_A}::uuid, ${UNIT_A}::uuid, ${UNIT_A}::uuid),
          (${BOB}::uuid, ${D1}::date, 2000, ${REGION_B}::uuid, ${UNIT_B}::uuid, ${UNIT_B}::uuid)`
  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits)
          VALUES (${ANNA}::uuid, ${REGION_A}::uuid, ${UNIT_A}::uuid, '2026-06-07', 'm365-copilot', 12, 0, 1200)`
  await buildUsageRollup(t.db)
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('Disconnect takes per-person Microsoft credits out of every total, and reconnect brings them back', () => {
  it("a person's My usage total drops on Disconnect and returns on reconnect", async () => {
    expect(await myTotal()).toBe(50)
    await disconnect()
    expect(await myTotal()).toBe(0)
    await reconnect()
    expect(await myTotal()).toBe(50)
  })

  it('one Business Unit total drops on Disconnect and returns on reconnect, and the other region never leaks in', async () => {
    expect(await unitBurn(unitA)).toBe(50)
    await disconnect()
    expect(await unitBurn(unitA)).toBe(0)
    await reconnect()
    expect(await unitBurn(unitA)).toBe(50)
  })

  it('the second region follows the same rule on its own figures', async () => {
    const unitB = { ...unitA, id: UNIT_B, code: 'da-b', displayName: 'Unit B', regionId: REGION_B, regionCode: 'da-b' }
    expect(await unitBurn(unitB)).toBe(20)
    await disconnect()
    expect(await unitBurn(unitB)).toBe(0)
    await reconnect()
    expect(await unitBurn(unitB)).toBe(20)
  })

  it('a rollup run and a billed rebuild while disconnected leave the totals to return at once on reconnect', async () => {
    const billedRows = async () => (await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM billed_unit_daily WHERE tool = 'm365-copilot'`)[0]!.n
    const billedBefore = await billedRows()
    await disconnect()
    await t.db.transaction((tx) => requestM365Rebuild(tx as never, 'test: rebuild while disconnected'))
    await buildUsageRollup(t.db)
    await runBilledUnitRollup(t.db, { now: new Date() })
    expect(await unitBurn(unitA)).toBe(0)
    await reconnect()
    expect(await unitBurn(unitA)).toBe(50)
    expect(await myTotal()).toBe(50)
    expect(await billedRows()).toBe(billedBefore)
  })

  it('the archive comparison of the live view against the rollup agrees while disconnected', async () => {
    const compare = () => t.db.transaction((tx) => comparePersonDays(tx as never, '2026-01-01', day(1)))
    expect(await compare()).toBeNull()
    await disconnect()
    expect(await compare()).toBeNull()
    await reconnect()
  })

  it('the archive proof succeeds, with the same readers, both connected and disconnected', async () => {
    const prove = async () => proveMonth(t.db as never, '2026-06-01', { commit: false })
    const connected = await prove()
    expect(connected.ok).toBe(true)
    await disconnect()
    const hidden = await prove()
    expect(hidden.ok).toBe(true)
    if (connected.ok && hidden.ok) expect(hidden.proof.readers).toEqual(connected.proof.readers)
    await reconnect()
  })

  it('a sampled Microsoft day record still reads while disconnected for the archive probe, and stays hidden from the display read', async () => {
    const [rec] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM unaccounted_usage WHERE tool = 'm365-copilot' AND teammate_id = ${ANNA}::uuid LIMIT 1`
    await disconnect()
    const read = (gate?: 'built') => t.db.transaction((tx) => fetchProviderDayDetail(tx as never, ANNA, rec!.id, gate ? { gate } : {}))
    expect(await read('built')).not.toBeNull()
    expect(await read()).toBeNull()
    await reconnect()
    expect(await read()).not.toBeNull()
  })

  it('Disconnect and reconnect each reset the report cache', async () => {
    const savedTtl = process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    resetReportCache()
    try {
      const warm = () => memoizedScan(['reset-probe'], async () => 1)
      await warm()
      await warm()
      expect(reportCacheStats().memoHits).toBeGreaterThan(0)
      await disconnect()
      expect(reportCacheStats().memoHits).toBe(0)
      await warm()
      await reconnect()
      expect(reportCacheStats().memoMisses).toBe(0)
    } finally {
      if (savedTtl === undefined) delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      else process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = savedTtl
      resetReportCache()
    }
  })

  it('a cached report is never served across Disconnect or reconnect, and returns to its own entry', async () => {
    const savedTtl = process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    resetReportCache()
    let runs = 0
    const read = () => withReportCache(routeEvent({ method: 'GET', session: platform() }), ['disconnect-cache'], async () => ++runs)
    try {
      const connected = await read()
      expect(await read()).toBe(connected)
      await disconnect()
      const hidden = await read()
      expect(hidden).not.toBe(connected)
      expect(await read()).toBe(hidden)
      await reconnect()
      // why(invariant): reconnect resets the cache, so the entry is recomputed once and then served again
      const again = await read()
      expect(again).not.toBe(hidden)
      expect(await read()).toBe(again)
    } finally {
      if (savedTtl === undefined) delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      else process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = savedTtl
      resetReportCache()
    }
  })

  it('Disconnect keeps the stored person days', async () => {
    await disconnect()
    const [row] = await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM m365_person_day`
    expect(row!.n).toBe(2)
    await reconnect()
  })
})
