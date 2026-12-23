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
import creditsGet from '../../../server/api/v1/m365/microsoft/credits.get'
import seatsCsvGet from '../../../server/api/v1/m365/microsoft/export.get'
import { recomputeSeatUnits, recordSeatUnitDay } from '../../../server/m365/seats'
import type { MicrosoftCreditsBody, MicrosoftPageBody } from '../../../shared/reports/microsoft-page'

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
const FINOPS = id(9)
const DEFAULT_A = '9a1e0000-0000-4000-8000-00000000e0b0'
const SUB_A = '9a1e0000-0000-4000-8000-00000000e0b3'
const TENANT = '9a1e0000-0000-4000-8000-0000000000f2'
const PROJECT = '9a1e0000-0000-4000-8000-00000000e0d1'

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const today = day(0)
const yesterday = day(-1)
const month = today.slice(0, 7)
const monthStart = `${month}-01`
const pulled = yesterday >= monthStart
const daysOver = Number(today.slice(8)) - 1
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
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES (${TENANT}, 'Fixture')`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION_A}::uuid, 'ma', 'Region A'), (${REGION_B}::uuid, 'mb', 'Region B')`
  await c`INSERT INTO org_unit (id, region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
          (${DEFAULT_A}::uuid, ${REGION_A}::uuid, NULL, 'ma', 'default', 'Default', 'bu', true),
          (${UNIT_A}::uuid, ${REGION_A}::uuid, ${DEFAULT_A}::uuid, 'ma.svc', 'ma-svc', 'Unit A', 'bu', true),
          (${SUB_A}::uuid, ${REGION_A}::uuid, ${UNIT_A}::uuid, 'ma.svc.sub', 'ma-svc-sub', 'Team A', 'team', false),
          (${UNIT_B}::uuid, ${REGION_B}::uuid, NULL, 'mb.svc', 'mb-svc', 'Unit B', 'bu', true)`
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
  await person(S3, 's3', 'developer', REGION_A, SUB_A)
  await person(S4, 's4', 'developer', REGION_B, UNIT_B)
  await person(FINOPS, 'finops', 'developer', REGION_B, UNIT_B)
  await grantReportAccess(c, FIN, 'finance')
  await grantReportAccess(c, FINOPS, 'finops')

  for (const k of ['s1', 's2', 's3', 's4']) {
    await c`INSERT INTO directory_roster (oid, mail, upn, display_name, assigned_sku_ids) VALUES (${`oid-${k}`}, ${`${k}@x.test`}, ${`${k}@x.test`}, ${`Person ${k}`}, ${[COPILOT_SKU]})`
  }
  await c`INSERT INTO m365_seat_read (read_at, report_refresh_date, rows, active_28d, licences_read_at) VALUES (now(), ${yesterday}, 4, 1, now())`
  await c`INSERT INTO m365_seat_activity (upn, last_activity_date) VALUES ('s1@x.test', ${day(-2)})`
  await recomputeSeatUnits(t.db as never, false)
  await recordSeatUnitDay(t.db as never, { tenantId: TENANT, day: today, reportRefreshDate: yesterday })
  await c`INSERT INTO m365_seat_unit_day (day, tenant_id, org_unit_id, seats, idle) VALUES
          (${day(-9)}::date, ${TENANT}, '9a1e0000-0000-4000-8000-00000000e0ff'::uuid, 5, 2), (${day(-9)}::date, ${TENANT}, NULL, 1, 1),
          (${day(-400)}::date, ${TENANT}, NULL, 9, 9), (${day(-8)}::date, ${TENANT}, NULL, 6, NULL), (${day(-9)}::date, 'another-tenant', NULL, 70, 7)`
  await c`INSERT INTO m365_service_day (day, state) VALUES (${day(-3)}::date, 'complete'), (${day(-2)}::date, 'missing'), (${yesterday}::date, 'provisional')`
  await c`INSERT INTO m365_service_usage (day, service_id, credits) VALUES (${day(-3)}::date, 'Cowork', 40), (${yesterday}::date, 'Cowork', 30), (${yesterday}::date, 'CopilotChat', 10)`
  await c`INSERT INTO finops_annotation (day, title, campaign_id, created_by) VALUES (${day(-2)}::date, 'Copilot launch', NULL, ${PLATFORM}::uuid), (${day(-40)}::date, 'Before the chart', NULL, ${PLATFORM}::uuid)`
  await c`INSERT INTO reporting_line (oid, display_name, job_function) VALUES ('oid-s1', 'Person s1', 'Finance'), ('oid-s2', 'Person s2', 'Finance'), ('oid-s3', 'Person s3', NULL)`
  await c`INSERT INTO reporting_line_setting (singleton, built_at) VALUES (true, now()) ON CONFLICT (singleton) DO UPDATE SET built_at = now()`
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

const everyRoute: [string, (who: Session) => Promise<unknown>][] = [
  ['the page', get],
  ['the credits', (who) => creditsGet(routeEvent({ method: 'GET', session: who }))],
  ['the seats download', (who) => seatsCsvGet(routeEvent({ method: 'GET', session: who }))],
  ['the idle seats download', (who) => idleCsv(routeEvent({ method: 'GET', session: who }))],
]
const limitsList = (who: Session) => limitsCsv(routeEvent({ method: 'GET', session: who }))
const audits = async (type: string, who: string) =>
  (await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_event WHERE event_type = ${type} AND actor_teammate_id = ${who}::uuid`)[0]!.n
const readers: [string, Session][] = [
  ['an Admin', sess(PLATFORM, 'platform-admin')],
  ['a region admin', sess(ADMIN_A, 'admin')],
  ['a finance grant holder', sess(FIN, 'developer', REGION_B)],
  ['a FinOps grant holder', sess(FINOPS, 'developer', REGION_B)],
]

describe('who can open the page', () => {
  it.each(readers)('%s reads the same whole-company page and may download every list', async (_, who) => {
    expect(await get(who)).toEqual(await get(sess(PLATFORM, 'platform-admin')))
    for (const [, read] of everyRoute) expect(await status(read(who))).toBe(200)
    if (pulled) expect(await status(limitsList(who))).toBe(200)
  })

  it('a teammate and a manager with no grant get 403 on every route', async () => {
    for (const who of [sess(DEV, 'developer'), sess(DEV, 'manager')]) {
      for (const [name, read] of everyRoute) expect(await status(read(who)), name).toBe(403)
      expect(await status(limitsList(who))).toBe(403)
    }
  })

  it('an operational grant alone does not open it, and an expired or revoked grant closes it', async () => {
    await grantReportAccess(t.client, DEV, 'operational')
    expect(await status(get(sess(DEV, 'developer')))).toBe(403)
    await t.client`DELETE FROM report_access_grant WHERE teammate_id = ${DEV}::uuid`
    await t.client`UPDATE report_access_grant SET expires_at = now() - interval '1 minute' WHERE teammate_id = ${FINOPS}::uuid`
    try {
      expect(await status(get(sess(FINOPS, 'developer', REGION_B)))).toBe(403)
    } finally {
      await t.client`UPDATE report_access_grant SET expires_at = NULL WHERE teammate_id = ${FINOPS}::uuid`
    }
    await t.client`UPDATE report_access_grant SET revoked_at = now(), revoked_by = ${PLATFORM}::uuid WHERE teammate_id = ${FIN}::uuid`
    try {
      for (const [name, read] of everyRoute) expect(await status(read(sess(FIN, 'developer', REGION_B))), name).toBe(403)
      expect(await status(limitsList(sess(FIN, 'developer', REGION_B)))).toBe(403)
    } finally {
      await t.client`UPDATE report_access_grant SET revoked_at = NULL, revoked_by = NULL WHERE teammate_id = ${FIN}::uuid`
    }
  })

  it('is not found while the preview is off, page and downloads alike', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    try {
      for (const [name, read] of everyRoute) expect(await status(read(sess(ADMIN_A, 'admin'))), name).toBe(404)
      expect(await status(limitsList(sess(ADMIN_A, 'admin')))).toBe(404)
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    }
  })

  it('tells the Microsoft card whether to link to the page', async () => {
    const one = async (s: Session) => ((await summaryGet(routeEvent({ method: 'GET', session: s }))) as { canOpenFullPage: boolean }).canOpenFullPage
    for (const [, who] of readers) expect(await one(who)).toBe(true)
    expect(await one(sess(DEV, 'developer'))).toBe(false)
  })
})

describe('the seats', () => {
  it('has a row per top-level unit with its teams under it, adding up to the total', async () => {
    const b = await get(sess(ADMIN_A, 'admin'))
    expect(b.seats).toMatchObject({ total: 4, active: 1, idle: 3, usdPerSeat: 30, idleMonthlyUsd: 90, namesHidden: false, idleIsEstimate: false })
    expect(b.seats!.rows.map((r) => [r.name, r.seats, r.idle, r.idleMonthlyUsd])).toEqual([
      ['Unit A', 3, 2, 60],
      ['Unit B', 1, 1, 30],
    ])
    expect(b.seats!.rows[0]!.children.map((r) => [r.kind, r.name, r.seats, r.idle])).toEqual([
      ['unit', 'Team A', 1, 1],
      ['direct', 'Directly in Unit A', 2, 1],
    ])
    expect(b.headline.startsWith('The company pays for 3 Copilot seats nobody used in 28 days: $90 a month.')).toBe(true)
  })

  it('gives the people a default unit holds a row of their own', async () => {
    await t.client`UPDATE teammate SET org_unit_id = ${DEFAULT_A}::uuid WHERE id = ${S3}::uuid`
    await recomputeSeatUnits(t.db as never, false)
    try {
      const rows = (await get(sess(PLATFORM, 'platform-admin'))).seats!.rows
      expect(rows.map((r) => [r.kind, r.name, r.seats])).toEqual([['unit', 'Unit A', 2], ['unit', 'Unit B', 1], ['default', 'Default, Region A', 1]])
    } finally {
      await t.client`UPDATE teammate SET org_unit_id = ${SUB_A}::uuid WHERE id = ${S3}::uuid`
      await recomputeSeatUnits(t.db as never, false)
    }
  })

  it("draws each day read, a removed unit's seats included, another tenant's and what is older than a year left out, and today equals the count above", async () => {
    const b = await get(sess(FIN, 'developer', REGION_B))
    expect(b.seatHistory).toEqual({
      since: day(-9),
      days: [
        { day: day(-9), seats: 6, active: 3, idle: 3 },
        { day: day(-8), seats: 6, active: null, idle: null },
        { day: today, seats: b.seats!.total, active: b.seats!.active, idle: b.seats!.idle },
      ],
    })
  })

  it('says a unit\'s region when another region has a top-level unit of the same name', async () => {
    await t.client`UPDATE org_unit SET display_name = 'Unit A' WHERE id = ${UNIT_B}::uuid`
    try {
      expect((await get(sess(ADMIN_A, 'admin'))).seats!.rows.map((r) => r.name)).toEqual(['Unit A, Region A', 'Unit A, Region B'])
    } finally {
      await t.client`UPDATE org_unit SET display_name = 'Unit B' WHERE id = ${UNIT_B}::uuid`
    }
  })

  it('gives the day the seats were counted beside the day the report runs to, and says when Microsoft changed the report', async () => {
    const counted = async () => (await get(sess(ADMIN_A, 'admin'))).seats!
    expect(await counted()).toMatchObject({ reportRefreshDate: yesterday, stale: false })
    await t.client`UPDATE m365_seat_read SET licences_read_at = ${`${day(-6)}T03:00:00Z`}::timestamptz`
    await t.client`INSERT INTO m365_read_status (read, permission, schema_failed_at) VALUES ('seat_report', 'granted', now())`
    try {
      expect(await counted()).toMatchObject({ reportRefreshDate: yesterday, licencesReadAt: `${day(-6)}T03:00:00Z`, stale: true })
    } finally {
      await t.client`UPDATE m365_seat_read SET licences_read_at = now()`
      await t.client`DELETE FROM m365_read_status WHERE read = 'seat_report'`
    }
  })

  it('says no price instead of a dollar when none is entered', async () => {
    await t.client`UPDATE m365_price SET retired_at = now()`
    try {
      const b = await get(sess(ADMIN_A, 'admin'))
      expect(b.seats).toMatchObject({ usdPerSeat: null, idleMonthlyUsd: null })
      expect(b.credits).toMatchObject({ usdPerCredit: null, usd: null })
      expect(b.headline.startsWith('The company pays for 3 Copilot seats nobody used in 28 days.')).toBe(true)
      expect((await creditsGet(routeEvent({ method: 'GET', session: sess(ADMIN_A, 'admin') }))) as MicrosoftCreditsBody).toMatchObject({ usd: null, usdPerCredit: null })
    } finally {
      await t.client`UPDATE m365_price SET retired_at = NULL`
    }
  })
})

describe('the credits', () => {
  const credits = () => creditsGet(routeEvent({ method: 'GET', session: sess(FINOPS, 'developer', REGION_B) })) as Promise<MicrosoftCreditsBody>

  it('counts seat holders who use Claude Code', async () => {
    const b = await get(sess(ADMIN_B, 'admin', REGION_B))
    expect(b.acrossTools).toEqual({ seatHoldersUsingClaudeCode: 3, idleInCopilot: 2, idleMonthlyUsd: 60 })
  })

  it('has no split by project, not a zero, while Microsoft gave no credits per person, and keeps the company total', async () => {
    await t.client`UPDATE m365_user_day SET state = 'missing'`
    try {
      const b = await get(sess(FINOPS, 'developer', REGION_B))
      expect(b.credits).toEqual({ asOf: null, missingDays: daysOver, credits: null, usdPerCredit: 0.5, usd: null })
      if (pulled) expect((await credits()).total).toBeGreaterThan(0)
    } finally {
      await t.client`UPDATE m365_user_day SET state = 'complete'`
    }
  })

  it.runIf(pulled && daysOver >= 2)('stops the split and the job functions at the last day given, and counts the days without', async () => {
    await t.client`UPDATE m365_user_day SET day = ${day(-2)}::date`
    try {
      const b = await get(sess(FINOPS, 'developer', REGION_B))
      expect(b.credits).toMatchObject({ asOf: day(-2), missingDays: daysOver - 1, credits: { assigned: 0, tagged: 0, none: 0, total: 0 } })
      expect((await credits()).jobFunctions.rows).toEqual([])
    } finally {
      await t.client`UPDATE m365_user_day SET day = ${yesterday}::date`
    }
  })

  it.runIf(pulled)('splits the month by how the credits reached a project, to the last day Microsoft gave them', async () => {
    const b = await get(sess(ADMIN_B, 'admin', REGION_B))
    expect(b.credits).toMatchObject({ asOf: yesterday, missingDays: daysOver - 1 })
    expect(b.credits.credits).toEqual({ assigned: 100, tagged: 50, none: 1024, total: 1174 })
    expect(b.credits.usd).toEqual({ assigned: 50, tagged: 25, none: 512, total: 587 })
  })

  it('charts each day from the first one read, with a gap where Microsoft reported nothing', async () => {
    const b = await credits()
    expect(b.days).toEqual([
      { day: day(-3), credits: 40, settling: false },
      { day: day(-2), credits: null, settling: false },
      { day: yesterday, credits: 40, settling: true },
    ])
    expect(b.markers).toEqual([{ day: day(-2), title: 'Copilot launch' }])
  })

  it('adds up the reported days of this month only', async () => {
    const b = await credits()
    const inMonth = b.days.filter((d) => d.day >= monthStart)
    const total = inMonth.reduce((a, d) => a + (d.credits ?? 0), 0)
    expect(b.total).toBe(total)
    expect(b.services.reduce((a, s) => a + s.credits, 0)).toBe(total)
    expect(b.missingDays).toBe(daysOver - inMonth.filter((d) => d.credits !== null).length)
    const card = (await summaryGet(routeEvent({ method: 'GET', session: sess(FINOPS, 'developer', REGION_B) }))) as { missingDays: number }
    expect(b.missingDays).toBe(card.missingDays)
    expect(b.asOf).toBe(pulled ? yesterday : null)
    expect(b.usd).toBe(pulled ? total * 0.5 : null)
  })

  it.runIf(pulled)('gives credits per active user by job function, small groups shown, people it cannot group last', async () => {
    const b = await credits()
    expect(b.jobFunctions).toMatchObject({ built: true, fieldLabel: 'Job title' })
    const page = (await get(sess(ADMIN_A, 'admin'))).credits
    expect([b.jobFunctions.asOf, b.jobFunctions.missingDays]).toEqual([page.asOf, page.missingDays])
    expect(b.jobFunctions.rows.map((r) => [r.label, r.people, r.perPerson])).toEqual([
      ['Finance', 2, 1350],
      ['Not in today\u2019s directory', 1, 1500],
      ['No job function', 1, 100],
    ])
  })
})

describe.runIf(pulled)('people at their Microsoft limit', () => {
  it('counts the whole company, with row security not hiding other people from a region admin', async () => {
    const b = await get(sess(ADMIN_A, 'admin'))
    expect(b.limits).toMatchObject({ asOf: yesterday, atOrOver: 3, onProjectWithBudgetLeft: 1 })
    expect(b.headline).toContain("3 people are at their Microsoft limit by TokenScope's count, and 1 of them is on projects with budget left.")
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

  it("names the people at a limit on a unit's page to an admin of any region, with an audit row, and to nobody below admin", async () => {
    const people = (who: Session, unit: string) =>
      peopleGet(routeEvent({ method: 'GET', session: who, params: { ccId: unit } })) as Promise<{ rows: { name: string }[] }>
    const before = await audits('microsoft-limit-people-opened', ADMIN_A)
    expect((await people(sess(ADMIN_A, 'admin'), UNIT_B)).rows.map((r) => r.name)).toEqual(['Person s4'])
    expect(await audits('microsoft-limit-people-opened', ADMIN_A)).toBe(before + 1)
    const [row] = await t.client<{ payload: unknown }[]>`
      SELECT payload FROM audit_event WHERE event_type = 'microsoft-limit-people-opened' AND actor_teammate_id = ${ADMIN_A}::uuid ORDER BY ts_recorded DESC LIMIT 1`
    expect(row!.payload).toEqual({ unitName: 'Unit B', people: 1 })
    expect(await status(people(sess(PLATFORM, 'platform-admin'), UNIT_B))).toBe(200)
    expect(await status(people(sess(FIN, 'developer', REGION_B), UNIT_B))).toBe(403)
    expect(await status(people(sess(DEV, 'developer'), UNIT_A))).toBe(403)
  })

  it('downloads the people on projects with budget left, and records it', async () => {
    const before = await audits('microsoft-limits-exported', FIN)
    const lines = csv(await limitsList(sess(FIN, 'developer', REGION_B)))
    expect(lines).toEqual(['name,email,business_unit,credits_used_this_month,limit_credits', 'Person s1,s1@x.test,Unit A,1200,1000'])
    expect(await audits('microsoft-limits-exported', FIN)).toBe(before + 1)
  })
})

describe('the downloads', () => {
  it('lists every idle seat holder in the company, and records who took the list', async () => {
    const before = await audits('microsoft-idle-seats-exported', ADMIN_A)
    const lines = csv(await idleCsv(routeEvent({ method: 'GET', session: sess(ADMIN_A, 'admin') })))
    expect(lines[0]).toBe('name,email,business_unit,last_activity')
    expect(lines.slice(1).map((l) => l.split(',')[1]).sort()).toEqual(['s2@x.test', 's3@x.test', 's4@x.test'])
    expect(await audits('microsoft-idle-seats-exported', ADMIN_A)).toBe(before + 1)
  })

  it('writes no audit row for a reader it refuses', async () => {
    await status(idleCsv(routeEvent({ method: 'GET', session: sess(DEV, 'developer') })))
    expect(await audits('microsoft-idle-seats-exported', DEV)).toBe(0)
  })

  it('exports the seats by unit, without names, and records it', async () => {
    const before = await audits('microsoft-seats-exported', FINOPS)
    const lines = csv(await seatsCsvGet(routeEvent({ method: 'GET', session: sess(FINOPS, 'developer', REGION_B) })))
    expect(lines).toEqual([
      'level,business_unit,under,seats,active,idle,idle_usd_per_month',
      '1,Unit A,,3,1,2,60.00',
      '2,Team A,Unit A,1,0,1,30.00',
      '2,Directly in Unit A,Unit A,2,1,1,30.00',
      '1,Unit B,,1,0,1,30.00',
    ])
    expect(await audits('microsoft-seats-exported', FINOPS)).toBe(before + 1)
  })
})

describe('names hidden by the tenant', () => {
  it('shows the company idle count as an estimate, no count per unit, and no idle list', async () => {
    await t.client`UPDATE m365_seat_read SET names_hidden = true`
    await recomputeSeatUnits(t.db as never, true)
    try {
      const b = await get(sess(ADMIN_A, 'admin'))
      expect(b.seats).toMatchObject({ total: 4, idle: 3, idleIsEstimate: true, namesHidden: true })
      expect(b.seats!.rows.every((r) => r.idle === null && r.active === null)).toBe(true)
      expect(b.headline).toContain('(an estimate: Microsoft hides names in its usage report)')
      expect(b.acrossTools!.idleInCopilot).toBeNull()
      expect(csv(await idleCsv(routeEvent({ method: 'GET', session: sess(PLATFORM, 'platform-admin') })))).toHaveLength(1)
    } finally {
      await t.client`UPDATE m365_seat_read SET names_hidden = false`
      await recomputeSeatUnits(t.db as never, false)
    }
  })
})

describe('an empty usage report', () => {
  it('shows no idle count, cost or list anywhere on the page, and says why', async () => {
    const [was] = await t.client<{ d: string }[]>`SELECT report_refresh_date::text AS d FROM m365_seat_read`
    await t.client`UPDATE m365_seat_read SET report_refresh_date = NULL`
    await recomputeSeatUnits(t.db as never, false)
    try {
      const all = await get(sess(PLATFORM, 'platform-admin'))
      expect(all.seats).toMatchObject({ total: 4, active: null, idle: null, idleMonthlyUsd: null, namesHidden: false })
      expect(all.seats!.rows.every((u) => u.idle === null && u.idleMonthlyUsd === null)).toBe(true)
      expect(all.acrossTools).toMatchObject({ idleInCopilot: null, idleMonthlyUsd: null })
      expect(all.headline).toContain("Microsoft's last usage report was empty")
      expect(csv(await idleCsv(routeEvent({ method: 'GET', session: sess(PLATFORM, 'platform-admin') })))).toHaveLength(1)
    } finally {
      await t.client`UPDATE m365_seat_read SET report_refresh_date = ${was!.d}::date`
      await recomputeSeatUnits(t.db as never, false)
    }
  })
})

describe('a disconnected tenant', () => {
  it('shows nothing it held, on the page or in the credits', async () => {
    await t.client`UPDATE m365_tenant SET disconnected_at = now()`
    try {
      const who = sess(PLATFORM, 'platform-admin')
      expect(await get(who)).toMatchObject({ connected: false, seats: null, seatHistory: { since: null, days: [] }, limits: null, acrossTools: null })
      expect(await creditsGet(routeEvent({ method: 'GET', session: who }))).toMatchObject({ connected: false, asOf: null, days: [], services: [] })
      expect(await status(seatsCsvGet(routeEvent({ method: 'GET', session: who })))).toBe(409)
    } finally {
      await t.client`UPDATE m365_tenant SET disconnected_at = NULL`
    }
  })
})
