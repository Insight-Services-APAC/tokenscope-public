// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import previewGet from '../../../server/api/v1/admin/settings/preview-features.get'
import previewPut from '../../../server/api/v1/admin/settings/preview-features.put'
import capabilitiesGet from '../../../server/api/v1/me/capabilities.get'
import homeGet from '../../../server/api/v1/me/home.get'
import usageGet from '../../../server/api/v1/me/usage.get'
import projectsGet from '../../../server/api/v1/me/projects.get'
import inboxGet from '../../../server/api/v1/me/inbox/index.get'
import regionIndex from '../../../server/api/v1/reports/region/index.get'
import reportsMeta from '../../../server/api/v1/reports/meta.get'
import workersEnablement from '../../../server/api/v1/admin/workers/enablement.get'
import workerRuns from '../../../server/api/v1/admin/worker-runs/index.get'
import diagnostics from '../../../server/api/v1/admin/diagnostics/index.get'
import alertCounts from '../../../server/api/v1/me/alert-counts.get'
import alertsGet from '../../../server/api/v1/me/alerts.get'
import { assertPreviewStillOn, previewRunToken, PreviewSwitchedOffError } from '../../../server/db/preview-features'
import { dispatchWorker } from '../../../server/workers/dispatch'
import { memoizedScan, resetReportCache } from '../../../server/reporting/report-cache'
import type { WorkerEntry } from '../../../server/workers/registry'
import m365TenantGet from '../../../server/api/v1/m365/tenant.get'
import m365TenantPost from '../../../server/api/v1/m365/tenant.post'
import m365TenantDelete from '../../../server/api/v1/m365/tenant.delete'
import m365Verify from '../../../server/api/v1/m365/tenant/verify.post'
import m365Backfill from '../../../server/api/v1/m365/tenant/backfill.post'
import m365PricesGet from '../../../server/api/v1/m365/prices.get'
import m365PricesPost from '../../../server/api/v1/m365/prices.post'
import m365PriceRetire from '../../../server/api/v1/m365/prices/retire.post'
import m365Finance from '../../../server/api/v1/m365/finance.get'
import m365Summary from '../../../server/api/v1/m365/summary.get'
import meM365Get from '../../../server/api/v1/me/m365/index.get'
import meM365Balance from '../../../server/api/v1/me/m365/balance.get'
import meM365SessionAssign from '../../../server/api/v1/me/m365/sessions/[id]/assign.post'
import m365UnitLimits from '../../../server/api/v1/m365/limits/units/[ccId].get'
import m365PeopleSettingsGet from '../../../server/api/v1/m365/people-settings.get'
import m365PeopleSettingsPost from '../../../server/api/v1/m365/people-settings.post'
import m365Seats from '../../../server/api/v1/m365/seats.get'
import m365SeatsIdle from '../../../server/api/v1/m365/seats/idle.get'
import m365Microsoft from '../../../server/api/v1/m365/microsoft.get'
import m365MicrosoftCredits from '../../../server/api/v1/m365/microsoft/credits.get'
import m365MicrosoftExport from '../../../server/api/v1/m365/microsoft/export.get'
import m365MicrosoftIdle from '../../../server/api/v1/m365/microsoft/idle-seats/export.get'
import m365MicrosoftLimits from '../../../server/api/v1/m365/microsoft/limits/export.get'
import m365Diagnostics from '../../../server/api/v1/admin/diagnostics/m365.get'
import { reportCondition } from '../../../server/alerts/engine'
import adminTeammates from '../../../server/api/v1/admin/teammates.get'
import adminUsers from '../../../server/api/v1/admin/users/index.get'
import assignablePeople from '../../../server/api/v1/assignments/people.get'
import reportAccessSearch from '../../../server/api/v1/admin/report-access/teammate-search.get'
import adminRegion from '../../../server/api/v1/admin/region/[regionId]/index.get'

let t: TestDb
let regionId = ''
let unitId = ''
let platformId = ''
let adminId = ''
let devId = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'pv-r', displayName: 'PV R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'pv.svc', code: 'pv-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  unitId = o!.id
  const mk = async (oid: string, role: string) => {
    const [row] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email: `${oid}@x.test`, role, regionId, orgUnitId: o!.id })
      .returning()
    return row!.id
  }
  platformId = await mk('oid-pv-platform', 'platform-admin')
  adminId = await mk('oid-pv-admin', 'admin')
  devId = await mk('oid-pv-dev', 'developer')
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

afterEach(async () => {
  delete process.env.NUXT_PREVIEW_FEATURES
  await t.client`DELETE FROM preview_feature_setting`
})

const sess = (id: string, role: string): Session =>
  ({ teammateId: id, email: `${role}@x.test`, displayName: role, role, regionId, orgPath: 'pv.svc', issuedAt: new Date().toISOString() }) as Session
const platform = () => sess(platformId, 'platform-admin')
const admin = () => sess(adminId, 'admin')
const dev = () => sess(devId, 'developer')

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

const offerBoth = () => {
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot,ai-budget'
}

async function setRow(m365: boolean, budget: boolean) {
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget)
    VALUES ('policy', ${m365}, ${budget})
    ON CONFLICT (key) DO UPDATE SET m365_copilot = EXCLUDED.m365_copilot, ai_budget = EXCLUDED.ai_budget`
}

describe('(a) the Preview features routes exist only where offered', () => {
  it('not offered: 404 for every role, GET and PUT, before any role check', async () => {
    for (const s of [platform(), admin(), dev()]) {
      expect(await status(previewGet(routeEvent({ method: 'GET', session: s })))).toBe(404)
      expect(await status(previewPut(routeEvent({ method: 'PUT', session: s, body: { 'ai-budget': true } })))).toBe(404)
    }
  })

  it('offered: platform-admin only; lists the offered switches, off with no row', async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
    expect(await status(previewGet(routeEvent({ method: 'GET', session: admin() })))).toBe(403)
    expect(await status(previewGet(routeEvent({ method: 'GET', session: dev() })))).toBe(403)
    const r = await previewGet(routeEvent({ method: 'GET', session: platform() }))
    expect(r.switches).toEqual([{ key: 'ai-budget', on: false }])
  })

  it('says what the ai-budget switch would move, as counts, only where that switch is offered', async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
    const r = (await previewGet(routeEvent({ method: 'GET', session: platform() }))) as { placements?: unknown }
    expect(r.placements).toEqual({ assignments: 0, defaults: 0, people: 0 })
    process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
    const other = (await previewGet(routeEvent({ method: 'GET', session: platform() }))) as { placements?: unknown }
    expect('placements' in other).toBe(false)
  })

  it('PUT: refuses a switch the deployment does not offer and an unknown key', async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
    expect(await status(previewPut(routeEvent({ method: 'PUT', session: platform(), body: { 'm365-copilot': true } })))).toBe(400)
    expect(await status(previewPut(routeEvent({ method: 'PUT', session: platform(), body: { other: true } })))).toBe(400)
    const [n] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM preview_feature_setting`
    expect(Number(n!.n)).toBe(0)
  })

  it('PUT: switches on and off, audited with before and after', async () => {
    offerBoth()
    const on = await previewPut(routeEvent({ method: 'PUT', session: platform(), body: { 'ai-budget': true } }))
    expect(on.switches).toEqual([
      { key: 'm365-copilot', on: false },
      { key: 'ai-budget', on: true },
    ])
    await previewPut(routeEvent({ method: 'PUT', session: platform(), body: { 'ai-budget': false } }))
    const audits = await t.client<{ payload: { before: Record<string, boolean>; after: Record<string, boolean> } }[]>`
      SELECT payload FROM audit_event WHERE event_type = 'preview-features-updated' ORDER BY ts_recorded`
    expect(audits.map((a) => [a.payload.before['ai-budget'], a.payload.after['ai-budget']])).toEqual([
      [false, true],
      [true, false],
    ])
  })

  it('PUT: a change clears the report cache; a save that changes nothing keeps it', async () => {
    offerBoth()
    const savedTtl = process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
    process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = '60000'
    try {
      resetReportCache()
      let computed = 0
      const read = () => memoizedScan(['preview-cache-test'], async () => ++computed)
      await read()
      await read()
      expect(computed).toBe(1)
      await previewPut(routeEvent({ method: 'PUT', session: platform(), body: { 'm365-copilot': true } }))
      await read()
      expect(computed).toBe(2)
      await previewPut(routeEvent({ method: 'PUT', session: platform(), body: { 'm365-copilot': true } }))
      await read()
      expect(computed).toBe(2)
    } finally {
      if (savedTtl === undefined) delete process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS
      else process.env.TOKENSCOPE_REPORT_CACHE_TTL_MS = savedTtl
      resetReportCache()
    }
  })
})

describe('capabilities: the only exempt surface', () => {
  const caps = (s: Session) => capabilitiesGet(routeEvent({ method: 'GET', session: s })) as Promise<Record<string, unknown>>

  it('not offered: exactly the keys it had before previews existed, for every role', async () => {
    for (const s of [platform(), admin(), dev()]) {
      expect(Object.keys(await caps(s)).sort()).toEqual(['can_create_projects', 'pm_own_region_only', 'region_id'])
    }
  })

  it('offered but all off: only a platform admin learns the page exists', async () => {
    offerBoth()
    await setRow(false, false)
    expect((await caps(platform())).preview_features_offered).toBe(true)
    expect('features' in (await caps(platform()))).toBe(false)
    for (const s of [admin(), dev()]) {
      const body = await caps(s)
      expect('preview_features_offered' in body).toBe(false)
      expect('features' in body).toBe(false)
    }
  })

  it.each([
    [false, false, undefined],
    [true, false, ['m365-copilot']],
    [false, true, ['ai-budget']],
    [true, true, ['m365-copilot', 'ai-budget']],
  ] as const)('row m365=%s budget=%s -> features %j', async (m365, budget, features) => {
    offerBoth()
    await setRow(m365, budget)
    expect((await caps(dev())).features).toEqual(features)
  })

  it('a switch the deployment does not offer is off whatever the row says', async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
    await setRow(true, false)
    expect('features' in (await caps(dev()))).toBe(false)
  })
})

type Call = () => Promise<unknown>
const GATE_ROUTES: Array<[string, Call]> = [
  ['me/home (developer)', () => homeGet(routeEvent({ method: 'GET', session: dev() }))],
  ['me/usage (developer)', () => usageGet(routeEvent({ method: 'GET', session: dev() }))],
  ['me/projects (developer)', () => projectsGet(routeEvent({ method: 'GET', session: dev() }))],
  ['me/inbox (developer)', () => inboxGet(routeEvent({ method: 'GET', session: dev() }))],
  ['reports/meta (platform)', () => reportsMeta(routeEvent({ method: 'GET', session: platform() }))],
  ['reports/region (platform)', () => regionIndex(routeEvent({ method: 'GET', session: platform(), query: { month: '2026-07', region: 'all' } }))],
  ['admin/workers/enablement (admin)', () => workersEnablement(routeEvent({ method: 'GET', session: admin() }))],
  ['admin/worker-runs (admin)', () => workerRuns(routeEvent({ method: 'GET', session: admin() }))],
  ['admin/diagnostics (platform)', () => diagnostics(routeEvent({ method: 'GET', session: platform() }))],
  ['me/inbox (platform)', () => inboxGet(routeEvent({ method: 'GET', session: platform() }))],
  ['me/alert-counts (platform)', () => alertCounts(routeEvent({ method: 'GET', session: platform() }))],
  ['me/alerts admin-providers (platform)', () => alertsGet(routeEvent({ method: 'GET', session: platform(), query: { menu: 'admin-providers' } }))],
  ['admin/teammates (platform)', () => adminTeammates(routeEvent({ method: 'GET', session: platform(), query: { region: regionId } }))],
  ['admin/users (platform)', () => adminUsers(routeEvent({ method: 'GET', session: platform(), query: { region: regionId } }))],
  ['admin/region (platform)', () => adminRegion(routeEvent({ method: 'GET', session: platform(), params: { regionId } }))],
  ['admin/report-access/teammate-search (platform)', () => reportAccessSearch(routeEvent({ method: 'GET', session: platform(), query: { q: 'x.test' } }))],
]

const BUDGET_ROUTES: Array<[string, Call]> = [
  ['assignments/people (platform)', () => assignablePeople(routeEvent({ method: 'GET', session: platform(), query: { q: 'x.test' } }))],
]

const TIME_KEY =
  /^(age|now|today|generated_?at|generatedAt|fetched_?at|fetchedAt|as_?of|asOf|server_?time|serverTime|issued_?at|issuedAt)$|(Age|_age|Minutes|_minutes|Ms|_ms|Duration|_duration)$|^(age|duration)[A-Z_]/
const RANDOM_ID_KEY = /^(errorCorrelationId|error_correlation_id|correlationId|correlation_id)$/
function normalise(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalise)
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => !TIME_KEY.test(k))
        .map(([k, x]) => [k, RANDOM_ID_KEY.test(k) && typeof x === 'string' ? '<id>' : normalise(x)]),
    )
  }
  return v
}

async function settle(call: Call): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  try {
    return { ok: true, body: normalise(JSON.parse(JSON.stringify(await call()))) }
  } catch (e) {
    return { ok: false, status: (e as { statusCode?: number }).statusCode ?? -1 }
  }
}

type RouteCall = (session: Session) => Promise<unknown>
const T_ID = '9a1e0000-0000-4000-8000-0000000000aa'
const NEW_ROUTES: Array<[string, RouteCall]> = [
  ['GET m365/tenant', (s) => m365TenantGet(routeEvent({ method: 'GET', session: s }))],
  ['POST m365/tenant', (s) => m365TenantPost(routeEvent({ method: 'POST', session: s, body: { tenantId: T_ID } }))],
  ['DELETE m365/tenant', (s) => m365TenantDelete(routeEvent({ method: 'DELETE', session: s }))],
  ['POST m365/tenant/verify', (s) => m365Verify(routeEvent({ method: 'POST', session: s }))],
  ['POST m365/tenant/backfill', (s) => m365Backfill(routeEvent({ method: 'POST', session: s, body: { from: '2026-10-01', to: '2026-10-02' } }))],
  ['GET m365/prices', (s) => m365PricesGet(routeEvent({ method: 'GET', session: s }))],
  ['POST m365/prices', (s) => m365PricesPost(routeEvent({ method: 'POST', session: s, body: { kind: 'credit', effectiveMonth: '2026-11', usdPerUnit: 0.01 } }))],
  ['POST m365/prices/retire', (s) => m365PriceRetire(routeEvent({ method: 'POST', session: s, body: { id: T_ID } }))],
  ['GET m365/finance', (s) => m365Finance(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/summary', (s) => m365Summary(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/seats', (s) => m365Seats(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/seats/idle', (s) => m365SeatsIdle(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/microsoft', (s) => m365Microsoft(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/microsoft/credits', (s) => m365MicrosoftCredits(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/microsoft/export', (s) => m365MicrosoftExport(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/microsoft/idle-seats/export', (s) => m365MicrosoftIdle(routeEvent({ method: 'GET', session: s }))],
  ['GET m365/microsoft/limits/export', (s) => m365MicrosoftLimits(routeEvent({ method: 'GET', session: s }))],
  ['GET admin/diagnostics/m365', (s) => m365Diagnostics(routeEvent({ method: 'GET', session: s }))],
  ['GET me/m365', (s) => meM365Get(routeEvent({ method: 'GET', session: s }))],
  ['GET me/m365/balance', (s) => meM365Balance(routeEvent({ method: 'GET', session: s }))],
  ['POST me/m365/sessions/{id}/assign', (s) => meM365SessionAssign(routeEvent({ method: 'POST', session: s, params: { id: T_ID }, body: { project_id: null } }))],
  ['GET m365/limits/units/{ccId}', (s) => m365UnitLimits(routeEvent({ method: 'GET', session: s, params: { ccId: T_ID } }))],
  ['GET m365/people-settings', (s) => m365PeopleSettingsGet(routeEvent({ method: 'GET', session: s }))],
  ['POST m365/people-settings', (s) => m365PeopleSettingsPost(routeEvent({ method: 'POST', session: s, body: { fetchDial: 2500, askDial: 2500, ingestCap: 1000 } }))],
]

describe('(a) m365-copilot: every new route is absent while off', () => {
  it.each(NEW_ROUTES)('%s: 404 for every role, not offered and offered off', async (_name, call) => {
    for (const who of [platform, admin, dev]) expect(await status(call(who()))).toBe(404)
    offerBoth()
    await setRow(false, true)
    for (const who of [platform, admin, dev]) expect(await status(call(who()))).toBe(404)
  })

  it('answers once on (the gate is the switch, not a missing route)', async () => {
    offerBoth()
    await setRow(true, false)
    expect(await status(m365TenantGet(routeEvent({ method: 'GET', session: platform() })))).toBe(200)
    expect(await status(m365TenantGet(routeEvent({ method: 'GET', session: dev() })))).toBe(403)
  })
})

async function fillM365() {
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES (${T_ID}, 'Fixture tenant')`
  await t.client`INSERT INTO m365_service_day (day, state) VALUES ('2026-07-01', 'complete'), ('2026-07-02', 'missing')`
  await t.client`INSERT INTO m365_service_usage (day, service_id, credits) VALUES ('2026-07-01', 'cowork', 1200)`
  await t.client`INSERT INTO m365_funding_month (month, funding_class, credits) VALUES ('2026-07-01', 'prepaid', 1000), ('2026-07-01', 'overage', 200)`
  await t.client`INSERT INTO m365_balance_snapshot (snapshot_day, billing_method, purchased, consumed, remaining) VALUES ('2026-07-02', 'prepaid', 5000, 1000, 4000)`
  await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2026-07-01', 0.01), ('seat', '2026-07-01', 30)`
  await t.client`INSERT INTO m365_read_status (read, permission) VALUES ('service', 'granted')`
  await t.client`INSERT INTO m365_seat_read (read_at, report_refresh_date, rows, active_28d, licences_read_at) VALUES (now(), '2026-07-01', 3, 2, now())`
  await t.client`INSERT INTO m365_seat_activity (upn, last_activity_date) VALUES ('oid-pv-dev@x.test', '2026-06-30')`
  await t.client`INSERT INTO m365_seat_unit (org_unit_id, region_id, seats, idle) SELECT org_unit_id, region_id, 3, 1 FROM teammate WHERE id = ${devId}::uuid`
  await t.client`INSERT INTO m365_seat_unit_day (day, tenant_id, org_unit_id, region_id, seats, idle) SELECT DATE '2026-07-01', ${T_ID}::text, org_unit_id, region_id, 3, 1 FROM teammate WHERE id = ${devId}::uuid`
  await reportCondition(t.db as never, 'm365-overage', { key: 'm365-overage:2026-07' }, {
    line: 'Microsoft 365 Copilot credits went into paid overage in 2026-07', href: '/reporting?scope=finance', month: '2026-07', detectedOn: '2026-07-02', credits: 200,
  })
}
const M365_ONLY = '9a1e0000-0000-4000-8000-0000000000ab'
async function fillM365People() {
  await t.client`UPDATE teammate SET signed_in_at = now() WHERE id = ${devId}::uuid`
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, source, signed_in_at)
    VALUES (${M365_ONLY}::uuid, ${'bill:' + M365_ONLY}, 'only-microsoft@x.test', 'Only Microsoft', 'developer', ${regionId}::uuid, ${unitId}::uuid, 'm365', NULL)`
  await t.client`INSERT INTO m365_person_map (ms_user_id, teammate_id) VALUES ('ms-dev', ${devId}::uuid), ('ms-only', ${M365_ONLY}::uuid)`
  await t.client`INSERT INTO m365_person_day (teammate_id, day, credits, session_count, region_id, org_unit_id)
    VALUES (${devId}::uuid, '2026-07-01', 3000, 2, ${regionId}::uuid, ${unitId}::uuid), (${M365_ONLY}::uuid, '2026-07-01', 40, 1, ${regionId}::uuid, ${unitId}::uuid)`
  await t.client`INSERT INTO m365_session (teammate_id, day, ms_row_id, credits) VALUES (${devId}::uuid, '2026-07-01', 's1', 2600)`
  await t.client`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids) VALUES (${devId}::uuid, '2026-07-01', 'done', 3000, ARRAY['ms-dev'])`
  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, credits, source, model_gap_reason)
    VALUES (${devId}::uuid, ${regionId}::uuid, ${unitId}::uuid, '2026-07-01', 'm365-copilot', 4, 0, 400, 'api-reconciled', 'provider-day-grain')`
  await t.client`INSERT INTO m365_user_day (day, state, pull_hash, people, credits) VALUES ('2026-07-01', 'complete', 'h', 2, 3040)`
  await t.client`INSERT INTO m365_policy (id, kind, per_user_limit, read_at) VALUES ('p1', 'selected-groups', 500, now())`
  await t.client`INSERT INTO m365_policy_service (policy_id, service_id, enabled) VALUES ('p1', 'cowork', true)`
  await t.client`INSERT INTO m365_policy_member (policy_id, teammate_id) VALUES ('p1', ${devId}::uuid)`
}
async function emptyM365People() {
  for (const tbl of ['m365_policy_member', 'm365_policy_service', 'm365_policy', 'm365_user_day', 'm365_detail_fetch', 'm365_session', 'm365_person_day', 'm365_person_map']) {
    await t.client.unsafe(`DELETE FROM ${tbl}`)
  }
  await t.client`DELETE FROM unaccounted_usage WHERE tool = 'm365-copilot'`
  await t.client`DELETE FROM teammate WHERE id = ${M365_ONLY}::uuid`
  await t.client`UPDATE teammate SET signed_in_at = NULL WHERE id = ${devId}::uuid`
}

async function emptyM365() {
  await t.client`DELETE FROM alert_condition WHERE kind LIKE 'm365-%'`
  for (const tbl of ['m365_seat_unit_day', 'm365_seat_unit', 'm365_seat_activity', 'm365_seat_read', 'm365_read_status', 'm365_price', 'm365_balance_snapshot', 'm365_funding_month', 'm365_service_usage', 'm365_service_day', 'm365_tenant']) {
    await t.client.unsafe(`DELETE FROM ${tbl}`)
  }
}

const TOTALS_ROUTES = GATE_ROUTES.filter(([name]) => /^(me\/home|me\/usage|me\/projects|reports\/region) /.test(name))
describe('m365-copilot on: no person, Business Unit or region total includes Microsoft', () => {
  it('covers the totals routes', () => expect(TOTALS_ROUTES).toHaveLength(4))
  it.each(TOTALS_ROUTES)('%s', async (_name, call) => {
    offerBoth()
    await setRow(true, false)
    const empty = await settle(call)
    expect(empty).toMatchObject({ ok: true })
    try {
      await fillM365()
      expect(await settle(call)).toEqual(empty)
    } finally {
      await emptyM365()
    }
  })
})

describe('(b) switch off after use: equal bodies with the Microsoft tables empty and filled', () => {
  it.each(GATE_ROUTES)('%s', async (_name, call) => {
    offerBoth()
    await setRow(false, false)
    await t.client`UPDATE teammate SET signed_in_at = now() WHERE id = ${devId}::uuid`
    const empty = await settle(call)
    expect(empty).toMatchObject({ ok: true })
    try {
      await fillM365()
      await fillM365People()
      expect(
        await t.client`SELECT public.m365_usage_on() AS on_, source, signed_in_at IS NULL AS never_in, device_confirmed_at IS NULL AS no_device,
                              EXISTS (SELECT 1 FROM actual_spend a WHERE a.teammate_id = teammate.id) AS billed
                         FROM teammate WHERE id = ${M365_ONLY}::uuid`,
      ).toEqual([{ on_: false, source: 'm365', never_in: true, no_device: true, billed: false }])
      const filled = await settle(call)
      expect(filled).toEqual(empty)
      delete process.env.NUXT_PREVIEW_FEATURES
      expect(await settle(call)).toEqual(empty)
    } finally {
      await emptyM365()
      await emptyM365People()
    }
  })
})

describe('(b) Microsoft 365 off after use, on the routes only ai-budget opens', () => {
  it.each(BUDGET_ROUTES)('%s', async (_name, call) => {
    offerBoth()
    await setRow(false, true)
    await t.client`UPDATE teammate SET signed_in_at = now() WHERE id = ${devId}::uuid`
    const empty = await settle(call)
    expect(empty).toMatchObject({ ok: true })
    try {
      await fillM365()
      await fillM365People()
      expect(await settle(call)).toEqual(empty)
    } finally {
      await emptyM365()
      await emptyM365People()
    }
  })
})

describe('(b)+(c) off means absent: equal bodies with and without the offer, all switches off', () => {
  it.each(GATE_ROUTES)('%s', async (_name, call) => {
    const plain = await settle(call)
    expect(plain).toMatchObject({ ok: true })
    offerBoth()
    await setRow(false, false)
    const offeredOff = await settle(call)
    expect(offeredOff).toEqual(plain)
    const text = JSON.stringify(offeredOff)
    expect(text).not.toMatch(/m365-copilot|ai-budget|Microsoft 365|AI budget/i)
  })
})

describe('(e) a run in flight when the switch goes off writes nothing', () => {
  it('a write commits only if the switch was on at the start and unchanged since', async () => {
    offerBoth()
    await setRow(false, true)
    await t.client`CREATE TABLE IF NOT EXISTS pv_scratch (n int)`
    const write = async (n: number, during?: () => Promise<void>) => {
      const token = await previewRunToken(t.db, 'ai-budget')
      await t.db.transaction(async (tx) => {
        await tx.execute(sql`INSERT INTO pv_scratch VALUES (${n})`)
        if (during) await during()
        await assertPreviewStillOn(tx, token)
      })
    }

    await write(1)

    await expect(
      write(2, async () => {
        await t.client`UPDATE preview_feature_setting SET ai_budget = false, updated_at = now()`
      }),
    ).rejects.toBeInstanceOf(PreviewSwitchedOffError)

    await setRow(false, true)
    await t.client`UPDATE preview_feature_setting SET updated_at = now()`
    await expect(
      write(3, async () => {
        await t.client`UPDATE preview_feature_setting SET ai_budget = false, updated_at = now()`
        await t.client`UPDATE preview_feature_setting SET ai_budget = true, updated_at = now()`
      }),
    ).rejects.toBeInstanceOf(PreviewSwitchedOffError)

    await t.client`UPDATE preview_feature_setting SET ai_budget = false, updated_at = now()`
    await expect(write(4)).rejects.toBeInstanceOf(PreviewSwitchedOffError)

    const rows = await t.client<{ n: number }[]>`SELECT n FROM pv_scratch ORDER BY n`
    expect(rows.map((r) => r.n)).toEqual([1])
  })
})

describe('audit names only offered switches', () => {
  it('a switch the deployment does not offer never appears in the payload', async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
    await previewPut(routeEvent({ method: 'PUT', session: platform(), body: { 'ai-budget': true } }))
    const [a] = await t.client<{ payload: unknown }[]>`
      SELECT payload FROM audit_event WHERE event_type = 'preview-features-updated' ORDER BY ts_recorded DESC LIMIT 1`
    expect(a!.payload).toEqual({
      before: { 'ai-budget': false },
      after: { 'ai-budget': true },
      effects: { 'ai-budget': { assignments: 0, defaults: 0, people: 0, people_changed: 0 } },
    })
  })
})

describe('dispatch: a preview worker does not run while its switch is off', () => {
  it('skips without running and without a worker_run row; runs once on', async () => {
    const run = vi.fn(async () => ({ ok: true }))
    const entry = { name: 'pv-test-worker', run, recommendedCron: '0 * * * *', description: 'test', preview: 'ai-budget' } as WorkerEntry
    const db = t.db as unknown as Parameters<typeof dispatchWorker>[0]

    const off = await dispatchWorker(db, entry)
    expect(off.skipped).toBe(true)
    expect(run).not.toHaveBeenCalled()
    const [none] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM worker_run WHERE worker_name = 'pv-test-worker'`
    expect(Number(none!.n)).toBe(0)

    offerBoth()
    await setRow(false, true)
    await dispatchWorker(db, entry)
    expect(run).toHaveBeenCalledTimes(1)
  })
})
