// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import pageGet from '../../../server/api/v1/m365/microsoft.get'
import idleCsv from '../../../server/api/v1/m365/microsoft/idle-seats/export.get'
import limitsCsv from '../../../server/api/v1/m365/microsoft/limits/export.get'
import peopleGet from '../../../server/api/v1/m365/limits/units/[ccId]/people.get'
import summaryGet from '../../../server/api/v1/m365/summary.get'
import { microsoftHeadline } from '../../../server/m365/microsoft-page'
import { recomputeSeatUnits } from '../../../server/m365/seats'
import type { MicrosoftPageBody } from '../../../shared/reports/microsoft-page'

let t: TestDb
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const COPILOT_SKU = '639dec6b-bb19-468b-871c-c5c441c4b0cb'
const REGION_A = '9a1e0000-0000-4000-8000-00000000e0a1'
const REGION_B = '9a1e0000-0000-4000-8000-00000000e0a2'
const UNIT_A = '9a1e0000-0000-4000-8000-00000000e0b1'
const UNIT_B = '9a1e0000-0000-4000-8000-00000000e0b2'
const id = (n: number) => `9a1e0000-0000-4000-8000-00000000e0c${n}`
const PLATFORM = id(0)
const ADMIN_A = id(1)
const ADMIN_B = id(2)
const DEV = id(3)
const FIN = id(4)
const S1 = id(5)
const S2 = id(6)
const S3 = id(7)
const S4 = id(8)
const PROJECT = '9a1e0000-0000-4000-8000-00000000e0d1'

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const today = day(0)
const yesterday = day(-1)
const month = today.slice(0, 7)
const monthStart = `${month}-01`
const pulled = yesterday >= monthStart
// why(invariant): the page counts this month's usage, and on the first UTC day of a month yesterday is last month, so the usage fixtures sit on today then.
const usageDay = pulled ? yesterday : today

const sess = (who: string, role: string, region = REGION_A): Session =>
  ({ teammateId: who, email: `${who}@x.test`, displayName: who, role, regionId: region, orgPath: region === REGION_A ? 'ma.svc' : 'mb.svc', issuedAt: new Date().toISOString() }) as Session
const get = (who: Session) => pageGet(routeEvent({ method: 'GET', session: who })) as Promise<MicrosoftPageBody>
const status = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}
const csv = (r: unknown) => String(r).trim().split('\n')

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f2', 'Fixture')`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION_A}::uuid, 'ma', 'Region A'), (${REGION_B}::uuid, 'mb', 'Region B')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
          (${UNIT_A}::uuid, ${REGION_A}::uuid, 'ma.svc', 'ma-svc', 'Unit A', 'bu', true),
          (${UNIT_B}::uuid, ${REGION_B}::uuid, 'mb.svc', 'mb-svc', 'Unit B', 'bu', true)`
  const person = (pid: string, key: string, role: string, region: string, unit: string) =>
    c`INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
      VALUES (${pid}::uuid, ${`oid-${key}`}, ${`${key}@x.test`}, ${`Person ${key}`}, ${role}, ${region}::uuid, ${unit}::uuid, now())`
  await person(PLATFORM, 'platform', 'platform-admin', REGION_A, UNIT_A)
  await person(ADMIN_A, 'adminA', 'admin', REGION_A, UNIT_A)
  await person(ADMIN_B, 'adminB', 'admin', REGION_B, UNIT_B)
  await person(DEV, 'dev', 'developer', REGION_A, UNIT_A)
  await person(FIN, 'fin', 'developer', REGION_B, UNIT_B)
  await person(S1, 's1', 'developer', REGION_A, UNIT_A)
  await person(S2, 's2', 'developer', REGION_A, UNIT_A)
  await person(S3, 's3', 'developer', REGION_A, UNIT_A)
  await person(S4, 's4', 'developer', REGION_B, UNIT_B)
  await grantReportAccess(c, FIN, 'finance')

  for (const k of ['s1', 's2', 's3', 's4']) {
    await c`INSERT INTO directory_roster (oid, mail, upn, display_name, assigned_sku_ids) VALUES (${`oid-${k}`}, ${`${k}@x.test`}, ${`${k}@x.test`}, ${`Person ${k}`}, ${[COPILOT_SKU]})`
  }
  await c`INSERT INTO m365_seat_read (read_at, report_refresh_date, rows, active_28d, licences_read_at) VALUES (now(), ${yesterday}, 4, 1, now())`
  await c`INSERT INTO m365_seat_activity (upn, last_activity_date) VALUES ('s1@x.test', ${day(-2)})`
  await recomputeSeatUnits(t.db as never, false)
  await c`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('seat', ${monthStart}::date, 30), ('credit', ${monthStart}::date, 0.5)`

  const rollup = (who: string, credits: number, basis: string, project: string | null, tool = 'm365-copilot') =>
    c`INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count, credits)
      SELECT ${usageDay}::date, tm.id, tm.region_id, tm.org_unit_id, ${project}::uuid, ${tool}, 'provider-usage', ${basis}, 1, 0, 1, ${credits}
        FROM teammate tm WHERE tm.id = ${who}::uuid`
  await c`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
          VALUES (${PROJECT}::uuid, 'MA-P', 'h-ma-p', 'MA P', 'billable', ${REGION_A}::uuid, ${UNIT_A}::uuid)`
  await rollup(S1, 100, 'assigned', PROJECT)
  await rollup(S1, 50, 'own-tag', PROJECT)
  await rollup(S2, 25, 'none', null)
  await rollup(S4, 999, 'none', null)
  await rollup(S1, 1, 'own-tag', null, 'claude-code')
  await rollup(S2, 1, 'own-tag', null, 'claude-code')
  await rollup(S4, 1, 'own-tag', null, 'claude-code')

  await c`INSERT INTO m365_user_day (day, state) VALUES (${yesterday}::date, 'complete')`
  for (const [who, credits, region, unit] of [[S1, 1200, REGION_A, UNIT_A], [S2, 1500, REGION_A, UNIT_A], [S3, 100, REGION_A, UNIT_A], [S4, 1500, REGION_B, UNIT_B]] as const) {
    await c`INSERT INTO m365_person_day (teammate_id, day, credits, region_id, cost_owning_unit_id) VALUES (${who}::uuid, ${yesterday}::date, ${credits}, ${region}::uuid, ${unit}::uuid)`
  }
  await c`INSERT INTO m365_policy (id, kind, per_user_limit, status) VALUES ('p-all', 'all-users', 1000, 'active')`
  await c`INSERT INTO m365_policy_service (policy_id, service_id, enabled) VALUES ('p-all', 'chat', true)`
  await c`INSERT INTO m365_policy_read (key, policies, groups, read_at) VALUES ('policy', 'ok', 'ok', now())`
  await c`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES (${PROJECT}::uuid, ${S1}::uuid, tstzrange(now() - interval '1 day', NULL))`
  await c`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  await c`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
          VALUES ('project', ${PROJECT}::uuid, 1000, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('who can open the page', () => {
  it('a teammate gets 403 on the page and both downloads', async () => {
    const dev = sess(DEV, 'developer')
    expect(await status(get(dev))).toBe(403)
    expect(await status(idleCsv(routeEvent({ method: 'GET', session: dev })))).toBe(403)
    expect(await status(limitsCsv(routeEvent({ method: 'GET', session: dev })))).toBe(403)
  })

  it('a finance grant reads the whole company but downloads nothing', async () => {
    const fin = sess(FIN, 'developer', REGION_B)
    const body = await get(fin)
    expect(body.scope).toEqual({ kind: 'company', name: 'The company' })
    expect(body.canDownload).toBe(false)
    expect(body.seats!.total).toBe(4)
    expect(await status(idleCsv(routeEvent({ method: 'GET', session: fin })))).toBe(403)
    expect(await status(limitsCsv(routeEvent({ method: 'GET', session: fin })))).toBe(403)
  })

  it('is not found while the preview is off, page and downloads alike', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    try {
      const admin = sess(ADMIN_A, 'admin')
      expect(await status(get(admin))).toBe(404)
      expect(await status(idleCsv(routeEvent({ method: 'GET', session: admin })))).toBe(404)
      expect(await status(limitsCsv(routeEvent({ method: 'GET', session: admin })))).toBe(404)
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    }
  })

  it('tells the Microsoft card whether to link to the page', async () => {
    const one = async (s: Session) => ((await summaryGet(routeEvent({ method: 'GET', session: s }))) as { canOpenFullPage: boolean }).canOpenFullPage
    expect(await one(sess(ADMIN_A, 'admin'))).toBe(true)
    expect(await one(sess(FIN, 'developer', REGION_B))).toBe(true)
    expect(await one(sess(DEV, 'developer'))).toBe(false)
  })
})

describe('the page, by scope', () => {
  it("a region admin reads their own region and not the other region's seats, credits or people", async () => {
    const b = await get(sess(ADMIN_A, 'admin'))
    expect(b.scope).toEqual({ kind: 'region', name: 'Region A' })
    expect(b.canDownload).toBe(true)
    expect(b.seats).toMatchObject({ total: 3, idle: 2, idleMonthlyUsd: 60, namesHidden: false, idleIsEstimate: false })
    expect(b.seats!.units.map((u) => u.unitName)).toEqual(['Unit A'])
    expect(b.credits.credits).toEqual({ assigned: 100, tagged: 50, none: 25, total: 175 })
    expect(b.credits.usd).toEqual({ assigned: 50, tagged: 25, none: 12.5, total: 87.5 })
    expect(b.acrossTools).toEqual({ seatHoldersUsingClaudeCode: 2, idleInCopilot: 1, idleMonthlyUsd: 30 })
    expect(b.headline.startsWith('Region A pays for 2 Copilot seats nobody used in 28 days: $60 a month.')).toBe(true)
  })

  it('a second region admin reads only their own', async () => {
    const b = await get(sess(ADMIN_B, 'admin', REGION_B))
    expect(b.scope.name).toBe('Region B')
    expect(b.seats).toMatchObject({ total: 1, idle: 1 })
    expect(b.credits.credits).toEqual({ assigned: 0, tagged: 0, none: 999, total: 999 })
    expect(b.acrossTools).toEqual({ seatHoldersUsingClaudeCode: 1, idleInCopilot: 1, idleMonthlyUsd: 30 })
  })

  it('a platform admin reads the company, with the second region added', async () => {
    const b = await get(sess(PLATFORM, 'platform-admin'))
    expect(b.scope.kind).toBe('company')
    expect(b.canDownload).toBe(true)
    expect(b.seats).toMatchObject({ total: 4, idle: 3, idleMonthlyUsd: 90 })
    expect(b.credits.credits.none).toBe(1024)
  })

  it('says no price instead of a dollar when none is entered', async () => {
    await t.client`UPDATE m365_price SET retired_at = now()`
    try {
      const b = await get(sess(ADMIN_A, 'admin'))
      expect(b.seats).toMatchObject({ seatPriced: false, idleMonthlyUsd: null })
      expect(b.credits).toMatchObject({ creditPriced: false, usd: null })
      expect(b.headline.startsWith('Region A pays for 2 Copilot seats nobody used in 28 days.')).toBe(true)
    } finally {
      await t.client`UPDATE m365_price SET retired_at = NULL`
    }
  })
})

describe.runIf(pulled)('people at their Microsoft limit', () => {
  it('counts a region on its own, with row security not hiding other people from a region admin', async () => {
    const a = await get(sess(ADMIN_A, 'admin'))
    expect(a.limits).toMatchObject({ asOf: yesterday, atOrOver: 2, onProjectWithBudgetLeft: 1 })
    expect(a.headline).toContain("2 people are at their Microsoft limit by TokenScope's count, and 1 of them is on projects with budget left.")
    const b = await get(sess(ADMIN_B, 'admin', REGION_B))
    expect(b.limits).toMatchObject({ atOrOver: 1, onProjectWithBudgetLeft: 0 })
    const all = await get(sess(PLATFORM, 'platform-admin'))
    expect(all.limits).toMatchObject({ atOrOver: 3, onProjectWithBudgetLeft: 1 })
  })

  it('leaves the clause out, not zero, when the policies cannot be read', async () => {
    await t.client`UPDATE m365_policy_read SET policies = 'denied'`
    try {
      const b = await get(sess(ADMIN_A, 'admin'))
      expect(b.limits).toBeNull()
      expect(b.headline).not.toMatch(/limit/)
    } finally {
      await t.client`UPDATE m365_policy_read SET policies = 'ok'`
    }
  })

  it('names the people at a limit only inside the admin region, even with a finance grant', async () => {
    const people = (who: Session, unit: string) =>
      peopleGet(routeEvent({ method: 'GET', session: who, params: { ccId: unit } })) as Promise<{ rows: unknown[] }>
    const admin = sess(ADMIN_A, 'admin')
    expect(await status(people(admin, UNIT_A))).toBe(200)
    expect(await status(people(admin, UNIT_B))).toBe(403)
    await grantReportAccess(t.client, ADMIN_A, 'finance')
    try {
      const withGrant = sess(ADMIN_A, 'admin')
      expect(await status(people(withGrant, UNIT_B))).toBe(403)
      expect(await status(people(withGrant, UNIT_A))).toBe(200)
    } finally {
      await t.client`DELETE FROM report_access_grant WHERE teammate_id = ${ADMIN_A}::uuid`
    }
    expect(await status(people(sess(PLATFORM, 'platform-admin'), UNIT_B))).toBe(200)
  })

  it('downloads the people on projects with budget left, inside the admin region only', async () => {
    const lines = csv(await limitsCsv(routeEvent({ method: 'GET', session: sess(ADMIN_A, 'admin') })))
    expect(lines[0]).toBe('name,email,business_unit,credits_used_this_month,limit_credits')
    expect(lines.slice(1)).toEqual(['Person s1,s1@x.test,Unit A,1200,1000'])
    const all = csv(await limitsCsv(routeEvent({ method: 'GET', session: sess(PLATFORM, 'platform-admin') })))
    expect(all).toHaveLength(2)
  })
})

describe('the idle seat download', () => {
  it('lists idle seat holders in the admin region and never the other region', async () => {
    const lines = csv(await idleCsv(routeEvent({ method: 'GET', session: sess(ADMIN_A, 'admin') })))
    expect(lines[0]).toBe('name,email,business_unit,last_activity')
    expect(lines.slice(1).map((l) => l.split(',')[1]).sort()).toEqual(['s2@x.test', 's3@x.test'])
    const all = csv(await idleCsv(routeEvent({ method: 'GET', session: sess(PLATFORM, 'platform-admin') })))
    expect(all).toHaveLength(4)
  })
})

describe('names hidden by the tenant', () => {
  it('shows the company idle count as an estimate, no region count, and no idle list', async () => {
    await t.client`UPDATE m365_seat_read SET names_hidden = true`
    await recomputeSeatUnits(t.db as never, true)
    try {
      const all = await get(sess(PLATFORM, 'platform-admin'))
      expect(all.seats).toMatchObject({ total: 4, idle: 3, idleIsEstimate: true, namesHidden: true })
      expect(all.headline).toContain('(an estimate: Microsoft hides names in its usage report)')
      expect(all.acrossTools!.idleInCopilot).toBeNull()
      const region = await get(sess(ADMIN_A, 'admin'))
      expect(region.seats!.idle).toBeNull()
      expect(region.headline).toContain('Microsoft hides names here')
      expect(csv(await idleCsv(routeEvent({ method: 'GET', session: sess(PLATFORM, 'platform-admin') })))).toHaveLength(1)
    } finally {
      await t.client`UPDATE m365_seat_read SET names_hidden = false`
      await recomputeSeatUnits(t.db as never, false)
    }
  })
})

describe('the headline sentence', () => {
  it('drops the limit sentence when limits are unreadable and says nobody when none is at a limit', () => {
    const base = { scopeName: 'The company', seats: 10, idle: 1, idleIsEstimate: false, idleMonthlyUsd: 30 }
    expect(microsoftHeadline({ ...base, limits: null })).toBe('The company pays for 1 Copilot seat nobody used in 28 days: $30 a month.')
    expect(microsoftHeadline({ ...base, limits: { atOrOver: 0, onProjectWithBudgetLeft: 0 } })).toContain("Nobody is at their Microsoft limit by TokenScope's count.")
    expect(microsoftHeadline({ ...base, seats: null, idle: null, limits: null })).toBe('Copilot seats have not been read yet.')
  })
})
