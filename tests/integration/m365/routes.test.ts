// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import tenantGet from '../../../server/api/v1/m365/tenant.get'
import tenantPost from '../../../server/api/v1/m365/tenant.post'
import tenantDelete from '../../../server/api/v1/m365/tenant.delete'
import verifyPost from '../../../server/api/v1/m365/tenant/verify.post'
import backfillPost from '../../../server/api/v1/m365/tenant/backfill.post'
import pricesGet from '../../../server/api/v1/m365/prices.get'
import pricesPost from '../../../server/api/v1/m365/prices.post'
import priceRetire from '../../../server/api/v1/m365/prices/retire.post'
import financeGet from '../../../server/api/v1/m365/finance.get'
import summaryGet from '../../../server/api/v1/m365/summary.get'
import seatsGet from '../../../server/api/v1/m365/seats.get'
import idleGet from '../../../server/api/v1/m365/seats/idle.get'
import limitsUnitGet from '../../../server/api/v1/m365/limits/units/[ccId].get'
import diagGet from '../../../server/api/v1/admin/diagnostics/m365.get'
import peopleSettingsGet from '../../../server/api/v1/m365/people-settings.get'
import peopleSettingsPost from '../../../server/api/v1/m365/people-settings.post'
import { reportCondition } from '../../../server/alerts/engine'

const graph = vi.hoisted(() => ({
  serviceUsage: vi.fn(),
  funding: vi.fn(),
  balance: vi.fn(),
  seatReport: vi.fn(),
  userUsageProbe: vi.fn(),
  spendingPolicies: vi.fn(),
  userSessions: vi.fn(),
  userServiceBalances: vi.fn(),
  policyGroups: vi.fn(),
}))
vi.mock('../../../server/azure/m365-cost', async (orig) => ({ ...(await orig<object>()), ...graph }))

let t: TestDb
const ids: Record<string, string> = {}
const region: Record<'a' | 'b', string> = { a: '', b: '' }
const unit: Record<'a' | 'b', string> = { a: '', b: '' }
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const savedTokenUrl = process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL
const T1 = '9a1e0000-0000-4000-8000-0000000000a1'
const T2 = '9a1e0000-0000-4000-8000-0000000000a2'
const COPILOT_SKU = '639dec6b-bb19-468b-871c-c5c441c4b0cb'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}
const thisMonth = () => day(0).slice(0, 7)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  delete process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  for (const k of ['a', 'b'] as const) {
    const [r] = await t.db.insert(schema.region).values({ code: `m3-${k}`, displayName: `M3 ${k}` }).returning()
    region[k] = r!.id
    const [o] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: `m3${k}.svc`, code: `m3${k}-svc`, displayName: `Unit ${k.toUpperCase()}`, unitType: 'bu' }).returning()
    unit[k] = o!.id
  }
  const mk = async (key: string, role: string, k: 'a' | 'b') => {
    const [row] = await t.db.insert(schema.teammate).values({ entraOid: `oid-${key}`, email: `${key}@x.test`, role, regionId: region[k], orgUnitId: unit[k] }).returning()
    ids[key] = row!.id
  }
  await mk('platform', 'platform-admin', 'a')
  await mk('adminA', 'admin', 'a')
  await mk('devA', 'developer', 'a')
  await mk('devB', 'developer', 'b')
  await mk('finance', 'developer', 'b')
  await grantReportAccess(t.client, ids.finance!, 'finance')
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  if (savedTokenUrl === undefined) delete process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL
  else process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL = savedTokenUrl
  await stopTestDb(t)
}, 30_000)

afterEach(() => {
  delete process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL
})

const sess = (key: string, role: string, k: 'a' | 'b' = 'a'): Session =>
  ({ teammateId: ids[key], email: `${key}@x.test`, displayName: key, role, regionId: region[k], orgPath: `m3${k}.svc`, issuedAt: new Date().toISOString() }) as Session
const platform = () => sess('platform', 'platform-admin')
const adminA = () => sess('adminA', 'admin')
const devA = () => sess('devA', 'developer')
const finance = () => sess('finance', 'developer', 'b')

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}
async function audits(type: string) {
  return [...(await t.client`SELECT payload FROM audit_event WHERE event_type = ${type} ORDER BY ts_recorded`)].map((r) => r.payload as Record<string, unknown>)
}

describe('tenant', () => {
  it('is platform-admin only, every route', async () => {
    for (const s of [adminA(), devA()]) {
      expect(await status(tenantGet(routeEvent({ method: 'GET', session: s })))).toBe(403)
      expect(await status(tenantPost(routeEvent({ method: 'POST', session: s, body: { tenantId: T1 } })))).toBe(403)
      expect(await status(tenantDelete(routeEvent({ method: 'DELETE', session: s })))).toBe(403)
      expect(await status(verifyPost(routeEvent({ method: 'POST', session: s })))).toBe(403)
      expect(await status(backfillPost(routeEvent({ method: 'POST', session: s, body: { from: day(-10), to: day(-5) } })))).toBe(403)
    }
  })

  it('refuses a tenant other than the sign-in one when the sign-in address names it', async () => {
    process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL = `https://login.microsoftonline.com/${T2}/oauth2/v2.0/token`
    expect(await status(tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: T1 } })))).toBe(400)
  })

  it('connects one tenant, audited, and refuses a second', async () => {
    const r = (await tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: T1.toUpperCase(), displayName: 'Fixture' } }))) as { tenant: { tenantId: string } }
    expect(r.tenant.tenantId).toBe(T1)
    expect((await audits('m365-tenant-connected')).at(-1)).toMatchObject({ tenantId: T1 })
    expect(await status(tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: T2 } })))).toBe(409)
    const g = (await tenantGet(routeEvent({ method: 'GET', session: platform() }))) as { reads: unknown[]; itRequest: string; today: string }
    expect(g.reads).toHaveLength(9)
    expect(g.itRequest).toContain('Reports.Read.All')
    for (const p of ['CopilotCostManagement-UserData.Read.All', 'CopilotCostManagement-Policy.Read.All', 'CopilotCostManagement-Assignment.Read.All', 'GroupMember.Read.All']) {
      expect(g.itRequest.split('\n').filter((l) => l.startsWith(`  - ${p}:`))).toHaveLength(1)
    }
    expect(g.today).toBe(day(0))
    expect(JSON.stringify(g)).not.toMatch(/secret/i)
  })

  it('verify records granted and missing from one real call per read, and stores no figures', async () => {
    graph.serviceUsage.mockResolvedValue({ kind: 'ok', rows: [{ date: day(-3), serviceId: 'cowork', credits: 5 }], duplicates: 0 })
    graph.funding.mockResolvedValue({ kind: 'missing', status: 404 })
    graph.balance.mockResolvedValue({ kind: 'denied', status: 403 })
    graph.seatReport.mockResolvedValue({ kind: 'failed', status: 500, detail: 'HTTP 500' })
    graph.userUsageProbe.mockResolvedValue({ kind: 'ok', rows: [{ userId: 'u-1', consumedQuantity: 3, unit: 'copilotCredit' }], duplicates: 0 })
    graph.spendingPolicies.mockResolvedValue({
      kind: 'ok',
      rows: [{ '@odata.type': '#microsoft.graph.selectedGroupsSpendingPolicy', id: 'pol-1', periodLimit: null, perUserLimit: 500 }],
      duplicates: 0,
    })
    graph.userSessions.mockResolvedValue({ kind: 'missing', status: 404 })
    graph.userServiceBalances.mockResolvedValue({ kind: 'denied', status: 403 })
    graph.policyGroups.mockResolvedValue({ kind: 'ok', rows: [], duplicates: 0 })
    const r = (await verifyPost(routeEvent({ method: 'POST', session: platform() }))) as { reads: Array<{ read: string; permission: string }> }
    expect(Object.fromEntries(r.reads.map((x) => [x.read, x.permission]))).toEqual({
      service: 'granted',
      funding: 'granted',
      balance: 'missing',
      seat_report: 'error',
      people: 'granted',
      sessions: 'granted',
      person_balance: 'missing',
      policies: 'granted',
      policy_groups: 'granted',
    })
    expect(graph.userSessions).toHaveBeenCalledWith('u-1', day(-3))
    expect(graph.policyGroups).toHaveBeenCalledWith('pol-1')
    expect([...(await t.client`SELECT 1 FROM m365_service_usage`)]).toHaveLength(0)
  })

  it('backfill takes completed days within 13 months only, audited', async () => {
    expect(await status(backfillPost(routeEvent({ method: 'POST', session: platform(), body: { from: day(-5), to: day(0) } })))).toBe(400)
    expect(await status(backfillPost(routeEvent({ method: 'POST', session: platform(), body: { from: day(-400), to: day(-1) } })))).toBe(400)
    const r = (await backfillPost(routeEvent({ method: 'POST', session: platform(), body: { from: day(-60), to: day(-1) } }))) as { tenant: { backfill: { from: string; to: string } } }
    expect(r.tenant.backfill).toMatchObject({ from: day(-60), to: day(-1) })
    expect((await audits('m365-backfill-requested')).at(-1)).toMatchObject({ from: day(-60), to: day(-1) })
  })

  it('disconnect keeps figures, closes the feature alerts, and reconnect brings them back', async () => {
    await t.client`INSERT INTO m365_service_day (day, state) VALUES (${day(-4)}, 'complete') ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${day(-4)}, 'cowork', 10) ON CONFLICT DO NOTHING`
    await reportCondition(t.db as never, 'm365-overage', { key: `m365-overage:${thisMonth()}` }, {
      line: 'overage', href: '/reporting?scope=finance', month: thisMonth(), detectedOn: day(0), credits: 1,
    })
    await tenantDelete(routeEvent({ method: 'DELETE', session: platform() }))
    expect([...(await t.client`SELECT 1 FROM alert_condition WHERE kind LIKE 'm365-%' AND cleared_at IS NULL`)]).toHaveLength(0)
    expect([...(await t.client`SELECT 1 FROM m365_service_usage`)]).toHaveLength(1)
    expect(await status(tenantDelete(routeEvent({ method: 'DELETE', session: platform() })))).toBe(404)
    expect((await audits('m365-tenant-disconnected')).at(-1)).toMatchObject({ tenantId: T1 })
    expect(await status(tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: T2 } })))).toBe(409)
    await tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: T1 } }))
    const s = (await summaryGet(routeEvent({ method: 'GET', session: platform() }))) as { connected: boolean; serviceCredits: number }
    expect(s.connected).toBe(true)
    expect(s.serviceCredits).toBeGreaterThanOrEqual(day(-4).slice(0, 7) === thisMonth() ? 10 : 0)
  })
})

describe('prices and the company line', () => {
  const month = thisMonth()
  it('only platform admins set prices', async () => {
    expect(await status(pricesGet(routeEvent({ method: 'GET', session: adminA() })))).toBe(403)
    expect(await status(pricesPost(routeEvent({ method: 'POST', session: adminA(), body: { kind: 'credit', effectiveMonth: month, usdPerUnit: 0.01 } })))).toBe(403)
  })

  it('no price: credits only, never dollars; other funding classes counted, never charged', async () => {
    await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES (${`${month}-01`}, 'prepaid', 1000), (${`${month}-01`}, 'overage', 200), (${`${month}-01`}, 'nonBillable', 50)`
    const f = (await financeGet(routeEvent({ method: 'GET', session: finance() }))) as {
      chargeback: { credits: number; usd: number | null }
      otherFundingClasses: string[]
    }
    expect(f.chargeback).toMatchObject({ credits: 1200, usd: null })
    expect(f.otherFundingClasses).toEqual(['nonBillable'])
  })

  it('a price prices the months it covers; replacing it is audited with before and after; retiring removes the dollars', async () => {
    await pricesPost(routeEvent({ method: 'POST', session: platform(), body: { kind: 'credit', effectiveMonth: month, usdPerUnit: 0.01 } }))
    let f = (await financeGet(routeEvent({ method: 'GET', session: finance() }))) as { chargeback: { usd: number | null } }
    expect(f.chargeback.usd).toBeCloseTo(12)
    const r = (await pricesPost(routeEvent({ method: 'POST', session: platform(), body: { kind: 'credit', effectiveMonth: month, usdPerUnit: 0.02 } }))) as { prices: Array<{ id: string; usdPerUnit: number }> }
    expect(r.prices).toHaveLength(1)
    expect((await audits('m365-price-set')).at(-1)).toMatchObject({ before: 0.01, after: 0.02 })
    expect([...(await t.client`SELECT 1 FROM m365_price WHERE retired_at IS NOT NULL`)]).toHaveLength(1)
    f = (await financeGet(routeEvent({ method: 'GET', session: finance() }))) as { chargeback: { usd: number | null } }
    expect(f.chargeback.usd).toBeCloseTo(24)
    await priceRetire(routeEvent({ method: 'POST', session: platform(), body: { id: r.prices[0]!.id } }))
    f = (await financeGet(routeEvent({ method: 'GET', session: finance() }))) as { chargeback: { usd: number | null } }
    expect(f.chargeback.usd).toBeNull()
    expect(await status(priceRetire(routeEvent({ method: 'POST', session: platform(), body: { id: r.prices[0]!.id } })))).toBe(404)
  })

  it('Finance needs the Finance grant; the summary goes with the Region report every teammate has', async () => {
    expect(await status(financeGet(routeEvent({ method: 'GET', session: devA() })))).toBe(403)
    expect(await status(summaryGet(routeEvent({ method: 'GET', session: devA() })))).toBe(200)
    expect(await status(summaryGet(routeEvent({ method: 'GET', session: finance() })))).toBe(200)
    expect(await status(financeGet(routeEvent({ method: 'GET', session: platform(), query: { month: '2999-01' } })))).toBe(400)
  })
})

describe('the company summary is company-open', () => {
  it('every signed-in role reads it, including a developer in the other region and a region admin', async () => {
    for (const session of [devA(), sess('devB', 'developer', 'b'), adminA(), platform()]) {
      expect(await status(summaryGet(routeEvent({ method: 'GET', session })))).toBe(200)
    }
  })

  it('it carries whole-company figures only, no Business Unit, region or person rows', async () => {
    const s = await summaryGet(routeEvent({ method: 'GET', session: devA() }))
    expect(Object.keys(s as object).sort()).toEqual(['canOpenFullPage', 'chargeback', 'connected', 'missingDays', 'month', 'provisionalDays', 'seats', 'serviceCredits', 'stale'])
  })
})

describe('seats', () => {
  beforeAll(async () => {
    const add = (oid: string, upn: string, name: string) =>
      t.client`INSERT INTO directory_roster (oid, mail, upn, display_name, assigned_sku_ids) VALUES (${oid}, ${upn}, ${upn}, ${name}, ${[COPILOT_SKU]})`
    await add('oid-devA', 'deva@x.test', 'Dev A')
    await add('oid-adminA', 'admina@x.test', 'Admin A')
    await add('oid-devB', 'devb@x.test', 'Dev B')
    await add('oid-outsider', 'out@x.test', 'Outsider')
    await t.client`INSERT INTO m365_seat_read (read_at, report_refresh_date, rows, active_28d, licences_read_at) VALUES (now(), ${day(-3)}, 4, 1, now())`
    await t.client`INSERT INTO m365_seat_activity (upn, last_activity_date) VALUES ('admina@x.test', ${day(-5)}), ('deva@x.test', ${day(-60)})`
    const { recomputeSeatUnits } = await import('../../../server/m365/seats')
    await recomputeSeatUnits(t.db as never, false)
  })

  it('a region admin sees only their own region, counts only', async () => {
    const r = (await seatsGet(routeEvent({ method: 'GET', session: adminA() }))) as { units: Array<{ unitName: string | null; seats: number; idle: number | null }> }
    expect(r.units).toEqual([expect.objectContaining({ unitName: 'Unit A', seats: 2, idle: 1 })])
    expect(JSON.stringify(r)).not.toMatch(/@x\.test|Dev A/)
  })

  it('each unit carries its idle cost at the seat price for the month; no price, no dollars', async () => {
    const none = (await seatsGet(routeEvent({ method: 'GET', session: adminA() }))) as { priced: boolean; units: Array<{ idleMonthlyUsd: number | null; monthlyUsd: number | null }> }
    expect(none.priced).toBe(false)
    expect(none.units.every((u) => u.idleMonthlyUsd === null && u.monthlyUsd === null)).toBe(true)
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('seat', date_trunc('month', now() AT TIME ZONE 'UTC')::date, 30)`
    try {
      const r = (await seatsGet(routeEvent({ method: 'GET', session: adminA() }))) as { priced: boolean; units: Array<{ unitName: string | null; seats: number; idle: number | null; monthlyUsd: number | null; idleMonthlyUsd: number | null }> }
      expect(r.priced).toBe(true)
      expect(r.units).toEqual([expect.objectContaining({ unitName: 'Unit A', seats: 2, idle: 1, monthlyUsd: 60, idleMonthlyUsd: 30 })])
    } finally {
      await t.client`DELETE FROM m365_price WHERE kind = 'seat'`
    }
  })

  it('FinOps reads seats by the same rule as this endpoint: a connected tenant whose licences were read', async () => {
    const { opportunities } = await import('../../../server/finops/opportunities')
    const { resolveServerClock } = await import('../../../shared/reports/clock')
    const m365Row = async () =>
      (await opportunities(t.db as never, resolveServerClock(new Date()), null)).licence.find((l) => l.lever === 'm365-copilot-seats')
    const both = async () => ({
      endpoint: ((await seatsGet(routeEvent({ method: 'GET', session: platform() }))) as { units: unknown[] }).units.length > 0,
      finops: (await m365Row())?.unavailable === null,
      why: (await m365Row())?.unavailable,
    })
    expect(await both()).toEqual({ endpoint: true, finops: true, why: null })
    await t.client`UPDATE m365_seat_read SET licences_read_at = NULL`
    try {
      expect(await both()).toEqual({ endpoint: false, finops: false, why: 'not-read' })
    } finally {
      await t.client`UPDATE m365_seat_read SET licences_read_at = now()`
    }
    const off = await t.client<{ tenant_id: string }[]>`
      UPDATE m365_tenant SET disconnected_at = now() WHERE disconnected_at IS NULL RETURNING tenant_id`
    expect(off.length).toBeGreaterThan(0)
    try {
      expect(await both()).toEqual({ endpoint: false, finops: false, why: 'not-connected' })
    } finally {
      await t.client`UPDATE m365_tenant SET disconnected_at = NULL WHERE tenant_id = ANY(${off.map((r) => r.tenant_id)})`
    }
  })

  it('no units before a directory read with licences', async () => {
    await t.client`UPDATE m365_seat_read SET licences_read_at = NULL`
    try {
      const r = (await seatsGet(routeEvent({ method: 'GET', session: platform() }))) as { units: unknown[] }
      expect(r.units).toEqual([])
    } finally {
      await t.client`UPDATE m365_seat_read SET licences_read_at = now()`
    }
  })

  it('a platform admin sees every unit and the seat holders not in TokenScope', async () => {
    const r = (await seatsGet(routeEvent({ method: 'GET', session: platform() }))) as { units: Array<{ unitName: string | null; seats: number }> }
    expect(r.units.map((u) => [u.unitName, u.seats]).sort()).toEqual([['Unit A', 2], ['Unit B', 1], [null, 1]].sort())
  })

  it('the idle list by name is admin only and region scoped', async () => {
    expect(await status(idleGet(routeEvent({ method: 'GET', session: devA() })))).toBe(403)
    expect(await status(seatsGet(routeEvent({ method: 'GET', session: finance() })))).toBe(403)
    const a = (await idleGet(routeEvent({ method: 'GET', session: adminA() }))) as { people: Array<{ name: string }> }
    expect(a.people.map((p) => p.name)).toEqual(['Dev A'])
    const all = (await idleGet(routeEvent({ method: 'GET', session: platform() }))) as { people: Array<{ name: string }>; total: number }
    expect(all.people.map((p) => p.name).sort()).toEqual(['Dev A', 'Dev B', 'Outsider'])
    expect(all.total).toBe(3)
  })

  it('records each page of the idle list with counts and no name, and nothing for a reader it refuses', async () => {
    const before = (await audits('microsoft-idle-seats-opened')).length
    await idleGet(routeEvent({ method: 'GET', session: platform(), query: { limit: '1' } }))
    await idleGet(routeEvent({ method: 'GET', session: adminA() }))
    expect(await status(idleGet(routeEvent({ method: 'GET', session: devA() })))).toBe(403)
    expect((await audits('microsoft-idle-seats-opened')).slice(before)).toEqual([{ people: 1, total: 3 }, { people: 1, total: 1 }])
  })

  it('the idle list is paged by keyset and searchable on the server (P10)', async () => {
    type Page = { people: Array<{ name: string }>; total: number; matched: number; nextCursor: string | null }
    const seen: string[] = []
    let after: string | null = null
    for (let i = 0; i < 4; i++) {
      const query: Record<string, string> = { limit: '1', ...(after ? { after } : {}) }
      const p = (await idleGet(routeEvent({ method: 'GET', session: platform(), query }))) as Page
      expect(p.people.length).toBeLessThanOrEqual(1)
      seen.push(...p.people.map((x) => x.name))
      after = p.nextCursor
      if (!after) break
    }
    expect(seen.sort()).toEqual(['Dev A', 'Dev B', 'Outsider'])
    const found = (await idleGet(routeEvent({ method: 'GET', session: platform(), query: { q: 'outsider' } }))) as Page
    expect(found).toMatchObject({ total: 3, matched: 1, nextCursor: null })
    expect(found.people.map((x) => x.name)).toEqual(['Outsider'])
    expect(await status(idleGet(routeEvent({ method: 'GET', session: platform(), query: { after: 'not-a-cursor' } })))).toBe(400)
    expect(await status(idleGet(routeEvent({ method: 'GET', session: platform(), query: { limit: '500' } })))).toBe(400)

    const sum = async () => ((await idleGet(routeEvent({ method: 'GET', session: platform() }))) as { checksum: string }).checksum
    const before = await sum()
    const [{ skus }] = (await t.client`SELECT assigned_sku_ids AS skus FROM directory_roster WHERE display_name = 'Outsider'`) as unknown as [{ skus: string[] }]
    await t.client`UPDATE directory_roster SET assigned_sku_ids = ${['9a1e0000-0000-4000-8000-00000000beef']} WHERE display_name = 'Outsider'`
    try {
      expect(await sum()).not.toBe(before)
    } finally {
      await t.client`UPDATE directory_roster SET assigned_sku_ids = ${skus} WHERE display_name = 'Outsider'`
    }
  })

  it('names hidden: no idle list, no per-unit idle, the company idle is an estimate', async () => {
    await t.client`UPDATE m365_seat_read SET names_hidden = true`
    const { recomputeSeatUnits } = await import('../../../server/m365/seats')
    await recomputeSeatUnits(t.db as never, true)
    try {
      const all = (await idleGet(routeEvent({ method: 'GET', session: platform() }))) as { people: unknown[] }
      expect(all.people).toEqual([])
      const s = (await summaryGet(routeEvent({ method: 'GET', session: platform() }))) as { seats: { seats: number; idle: number; idleIsEstimate: boolean } }
      expect(s.seats).toMatchObject({ seats: 4, idle: 3, idleIsEstimate: true })
      const d = (await diagGet(routeEvent({ method: 'GET', session: platform() }))) as { seats: { namesHidden: boolean } }
      expect(d.seats.namesHidden).toBe(true)
    } finally {
      await t.client`UPDATE m365_seat_read SET names_hidden = false`
      await recomputeSeatUnits(t.db as never, false)
    }
  })

  it('before a directory read with licences there is no seat count and no cost, never zero', async () => {
    await t.client`UPDATE m365_seat_read SET licences_read_at = NULL`
    const s = (await summaryGet(routeEvent({ method: 'GET', session: platform() }))) as { seats: Record<string, unknown> }
    try {
      expect(s.seats).toMatchObject({ licencesReadAt: null, seats: null, idle: null, monthlyUsd: null, idleMonthlyUsd: null })
    } finally {
      await t.client`UPDATE m365_seat_read SET licences_read_at = now()`
    }
  })
})

describe('per-person dials and ramp (#709)', () => {
  const body = { fetchDial: 3000, askDial: 4000, ingestCap: 5000 }
  it('is platform-admin only', async () => {
    for (const s of [adminA(), devA()]) {
      expect(await status(peopleSettingsGet(routeEvent({ method: 'GET', session: s })))).toBe(403)
      expect(await status(peopleSettingsPost(routeEvent({ method: 'POST', session: s, body })))).toBe(403)
    }
  })

  it('reads the defaults with no row, saves a step, audits before and after', async () => {
    await t.client`DELETE FROM m365_people_setting`
    const before = (await peopleSettingsGet(routeEvent({ method: 'GET', session: platform() }))) as { settings: unknown }
    expect(before.settings).toEqual({ fetchDial: 2500, askDial: 2500, ingestCap: 1000 })
    const saved = (await peopleSettingsPost(routeEvent({ method: 'POST', session: platform(), body }))) as { settings: unknown }
    expect(saved.settings).toEqual(body)
    const everyone = (await peopleSettingsPost(routeEvent({ method: 'POST', session: platform(), body: { ...body, ingestCap: null } }))) as { settings: unknown }
    expect(everyone.settings).toEqual({ ...body, ingestCap: null })
    const a = await audits('m365-people-settings-changed')
    expect(a.at(-2)).toEqual({ before: { fetchDial: 2500, askDial: 2500, ingestCap: 1000 }, after: body })
    expect(a.at(-1)).toMatchObject({ after: { ingestCap: null } })
  })

  it('refuses a step off the ramp and a dial that is not positive', async () => {
    for (const bad of [{ ...body, ingestCap: 2000 }, { ...body, fetchDial: 0 }, { ...body, askDial: -1 }, { ...body, extra: 1 }]) {
      expect(await status(peopleSettingsPost(routeEvent({ method: 'POST', session: platform(), body: bad })))).toBe(400)
    }
  })
})

describe('Diagnostics, per person (#709)', () => {
  it("counts the month's days, the people not added yet, overrun days and the policy read; no person", async () => {
    const d = day(-1)
    if (d.slice(0, 7) !== thisMonth()) return
    await t.client`INSERT INTO m365_user_day (day, state, people, credits, not_ingested, not_ingested_credits)
                   VALUES (${d}::date, 'complete', 40, 9000, 3, 120) ON CONFLICT (day) DO NOTHING`
    await t.client`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun)
                   VALUES (${ids.devA!}::uuid, ${d}::date, 'done', 10, ARRAY['oid-devA'], true) ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_policy_read (key, policies, groups, read_at) VALUES ('policy', 'ok', 'denied', now())
                   ON CONFLICT (key) DO UPDATE SET policies = 'ok', groups = 'denied', read_at = now()`
    try {
      const b = (await diagGet(routeEvent({ method: 'GET', session: platform() }))) as { perPerson: Record<string, unknown> }
      expect(b.perPerson).toMatchObject({
        days: { complete: 1 },
        people: 40,
        credits: 9000,
        notIngested: { people: 3, credits: 120 },
        overrunDays: 1,
        limits: { readable: true, partial: true, policies: 'ok', groups: 'denied' },
      })
      expect(JSON.stringify(b.perPerson)).not.toContain(ids.devA!)
    } finally {
      await t.client`DELETE FROM m365_detail_fetch WHERE teammate_id = ${ids.devA!}::uuid`
      await t.client`DELETE FROM m365_user_day WHERE day = ${d}::date`
      await t.client`DELETE FROM m365_policy_read`
    }
  })
})

describe('Disconnect empties every Microsoft read route', () => {
  const m = () => day(-1).slice(0, 7)
  const q = () => ({ month: m() })
  const readAll = async () => ({
    finance: (await financeGet(routeEvent({ method: 'GET', session: finance(), query: q() }))) as {
      connected: boolean; days: unknown[]; services: unknown[]; funding: unknown[]; serviceCredits: number; chargeback: { credits: number }; runout: unknown; seats: unknown
    },
    summary: (await summaryGet(routeEvent({ method: 'GET', session: platform() }))) as { connected: boolean; serviceCredits: number; seats: unknown; chargeback: { credits: number } },
    seats: (await seatsGet(routeEvent({ method: 'GET', session: platform() }))) as { units: unknown[]; reportRefreshDate: string | null },
    idle: (await idleGet(routeEvent({ method: 'GET', session: platform() }))) as { people: unknown[]; total: number },
    diag: (await diagGet(routeEvent({ method: 'GET', session: platform() }))) as { connected: boolean; seats: unknown; serviceMinusFunding: number | null },
    limits: (await limitsUnitGet(routeEvent({ method: 'GET', session: platform(), params: { ccId: unit.a } }))) as { count: unknown },
  })

  beforeAll(async () => {
    await t.client`UPDATE org_unit SET is_cost_owning_unit = true WHERE id = ${unit.a}::uuid`
    await t.client`INSERT INTO m365_service_day (day, state) VALUES (${day(-1)}, 'complete') ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${day(-1)}, 'cowork', 25) ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES (${m() + '-01'}, 'prepaid', 1000) ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_seat_read (read_at, report_refresh_date, rows, active_28d, licences_read_at) VALUES (now(), ${day(-3)}, 4, 1, now()) ON CONFLICT DO NOTHING`
    await t.client`INSERT INTO m365_seat_unit (org_unit_id, region_id, seats, idle) VALUES (${unit.a}::uuid, ${region.a}::uuid, 2, 1) ON CONFLICT DO NOTHING`
  })

  it('every route returns the not-connected state, the stored rows stay, and a reconnect shows them again', async () => {
    const before = await readAll()
    expect(before.finance.connected).toBe(true)
    expect(before.finance.serviceCredits).toBeGreaterThan(0)
    expect(before.finance.funding.length).toBeGreaterThan(0)
    expect(before.summary.serviceCredits).toBeGreaterThanOrEqual(0)
    expect(before.seats.units.length).toBeGreaterThan(0)
    expect(before.idle.total).toBeGreaterThan(0)

    await tenantDelete(routeEvent({ method: 'DELETE', session: platform() }))
    try {
      const off = await readAll()
      expect(off.finance).toMatchObject({ connected: false, days: [], services: [], funding: [], serviceCredits: 0, chargeback: { credits: 0 }, runout: null, seats: null })
      expect(off.summary).toMatchObject({ connected: false, serviceCredits: 0, seats: null, chargeback: { credits: 0 } })
      expect(off.seats).toEqual(expect.objectContaining({ units: [], reportRefreshDate: null }))
      expect(off.idle).toMatchObject({ people: [], total: 0 })
      expect(off.diag).toMatchObject({ connected: false, seats: null, serviceMinusFunding: null, perPerson: null })
      expect(off.limits.count).toBeNull()
      expect([...(await t.client`SELECT 1 FROM m365_service_usage`)].length).toBeGreaterThan(0)
      expect([...(await t.client`SELECT 1 FROM m365_funding_month`)].length).toBeGreaterThan(0)
    } finally {
      await tenantPost(routeEvent({ method: 'POST', session: platform(), body: { tenantId: T1 } }))
    }

    const after = await readAll()
    expect(after.finance.connected).toBe(true)
    expect(after.finance.serviceCredits).toBe(before.finance.serviceCredits)
    expect(after.finance.funding).toEqual(before.finance.funding)
    expect(after.seats.units).toEqual(before.seats.units)
    expect(after.idle.total).toBe(before.idle.total)
  })
})

describe('Diagnostics, the two reports added up', () => {
  type Sums = {
    months: Array<{ month: string; daysLoaded: number; serviceCredits: number; fundingCredits: number | null; difference: number | null; repeatedRowsDropped: number }>
    days: Array<{ day: string; serviceCredits: number | null }>
  }
  const twoMonthsBack = () => {
    const d = new Date(`${thisMonth()}-01T00:00:00Z`)
    d.setUTCMonth(d.getUTCMonth() - 2)
    return d.toISOString().slice(0, 7)
  }

  it('shows the daily sum and the monthly funding sum side by side, with days loaded and repeated rows dropped; the difference is the two subtracted', async () => {
    const m = twoMonthsBack()
    await t.client`INSERT INTO m365_service_day (day, state, dup_rows_dropped) VALUES (${m + '-03'}::date, 'complete', 2), (${m + '-04'}::date, 'complete', 1), (${m + '-05'}::date, 'missing', 0)`
    await t.client`INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${m + '-03'}::date, 'cowork', 100), (${m + '-04'}::date, 'cowork', 30), (${m + '-04'}::date, 'workiq', 20)`
    await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES (${m + '-01'}::date, 'prepaid', 100), (${m + '-01'}::date, 'overage', 20)`
    try {
      const d = (await diagGet(routeEvent({ method: 'GET', session: platform() }))) as { sums: Sums }
      const row = d.sums.months.find((x) => x.month === m)!
      expect(row).toEqual({ month: m, daysLoaded: 2, serviceCredits: 150, fundingCredits: 120, difference: 30, repeatedRowsDropped: 3 })
      expect(row.difference).toBe(row.serviceCredits - row.fundingCredits!)
      for (const x of d.sums.months) if (x.fundingCredits !== null) expect(x.difference).toBe(x.serviceCredits - x.fundingCredits)
      expect(d.sums.months.map((x) => x.month)).toEqual([thisMonth(), expect.any(String), m])
    } finally {
      await t.client`DELETE FROM m365_service_usage WHERE day >= ${m + '-01'}::date AND day <= ${m + '-28'}::date`
      await t.client`DELETE FROM m365_service_day WHERE day >= ${m + '-01'}::date AND day <= ${m + '-28'}::date`
      await t.client`DELETE FROM m365_funding_month WHERE month = ${m + '-01'}::date`
    }
  })

  it('fractional credits show a difference equal to the shown sums subtracted', async () => {
    const m = twoMonthsBack()
    await t.client`INSERT INTO m365_service_day (day, state) VALUES (${m + '-03'}::date, 'complete')`
    await t.client`INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${m + '-03'}::date, 'cowork', 1.4)`
    await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES (${m + '-01'}::date, 'prepaid', 0.5)`
    try {
      const d = (await diagGet(routeEvent({ method: 'GET', session: platform() }))) as { sums: Sums }
      const row = d.sums.months.find((x) => x.month === m)!
      expect(row).toMatchObject({ serviceCredits: 1, fundingCredits: 1, difference: 0 })
    } finally {
      await t.client`DELETE FROM m365_service_usage WHERE day >= ${m + '-01'}::date AND day <= ${m + '-28'}::date`
      await t.client`DELETE FROM m365_service_day WHERE day >= ${m + '-01'}::date AND day <= ${m + '-28'}::date`
      await t.client`DELETE FROM m365_funding_month WHERE month = ${m + '-01'}::date`
    }
  })

  it('a month with no funding report has no difference, never zero', async () => {
    const d = (await diagGet(routeEvent({ method: 'GET', session: platform() }))) as { sums: Sums }
    const empty = d.sums.months.find((x) => x.fundingCredits === null)
    if (empty) expect(empty.difference).toBeNull()
  })
})
