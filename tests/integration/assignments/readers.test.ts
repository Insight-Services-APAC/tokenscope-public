// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import { buildUsageRollup } from '../helpers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import projectGet from '../../../server/api/v1/me/projects/[code]/index.get'
import teamExportGet from '../../../server/api/v1/me/projects/[code]/team/export.get'
import projectReportGet from '../../../server/api/v1/reports/project/[code].get'
import untaggedGet from '../../../server/api/v1/me/sessions/untagged.get'
import {
  ONE_PROJECT_PAGE,
  completeCostCentreProjectResiduals,
  completeOneProjectSpend,
  completeProjectAxisPopulation,
  completeProjectPeople,
  completeProjectSpend,
  completeProjectDailySpend,
  completeTeammateProjectSpend,
  projectAssignedFreshness,
  projectTotalsBasis,
  projectTotalsFreshness,
} from '../../../server/usage/complete-spend'
import projectsSummaryGet from '../../../server/api/v1/me/projects/summary.get'
import myUsageGet from '../../../server/api/v1/me/usage.get'
import { calendarMonthWindow, monthToDateWindow } from '../../../server/utils/period'
import { REFRESH_DAYS, runUsageRollup } from '../../../server/workers/usage-rollup'
import { costCentreRosterScope, fetchCostCentreProjectShare } from '../../../server/reporting/cost-centres'
import { laneOnAnyProjectSql, laneOnProjectArraySql, laneOnProjectsSql } from '../../../server/usage/ladder'
import { fetchOverSoftCap } from '../../../server/reporting/engine/over-soft-cap'
import { fetchUnitPeopleUsage } from '../../../server/reporting/unit-people'
import { resetReportCache } from '../../../server/reporting/report-cache'
import { tagUnaccountedTx } from '../../../server/utils/tag-unaccounted'
import { projectModelMix, projectModelSeriesPair, projectSeriesPairAndTaggedDays, projectSpendByActivity, projectTaggedDays } from '../helpers/project-spend'

type Handler = (e: H3Event) => unknown

let t: TestDb
let region = ''
const unit: Record<string, string> = {}
const who: Record<string, string> = {}
let P = ''
let big = ''
let small = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const day = (offset: number) => {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}
const D0 = day(-20)
const D1 = day(-19)
const D2 = day(-18)
const WINDOW = { startIso: `${D0}T00:00:00.000Z`, endIso: `${day(-17)}T00:00:00.000Z` }
const RANGE = { from: D0, to: D2 }

async function addUnit(code: string, path: string, parent: string | null): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, ${parent}::uuid, ${path}::ltree, ${code}, ${'Unit ' + code},
            ${parent === null ? 'region' : 'bu'}, ${parent !== null})
    RETURNING id::text AS id`
  unit[code] = r!.id
}

async function addPerson(key: string, unitCode: string, role = 'developer', signedIn = true): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
    VALUES (${'oid-' + key}, ${key + '@rd.test'}, ${'Person ' + key}, ${role}, ${region}::uuid, ${unit[unitCode]}::uuid, true,
            ${signedIn ? new Date().toISOString() : null}::timestamptz)
    RETURNING id::text AS id`
  who[key] = r!.id
}

async function providerDay(key: string, d: string, usd: number): Promise<void> {
  await t.client`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    SELECT tm.id, ${d}::date, 'claude-code', 1000, 0, ${usd}, 'anthropic-analytics-api', false,
           tm.region_id, tm.org_unit_id, tm.org_unit_id, 'ingest-snapshot'
      FROM teammate tm WHERE tm.id = ${who[key]}::uuid`
}

async function restOfDay(key: string, d: string, usd: number, project: string | null = null): Promise<void> {
  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, project_id, project_basis)
    SELECT tm.id, tm.region_id, tm.org_unit_id, ${d}::date, 'claude-code', ${usd}, 1000,
           ${project}::uuid, ${project === null ? null : 'person-tag'}
      FROM teammate tm WHERE tm.id = ${who[key]}::uuid`
}

async function assign(o: { people?: string[]; units?: string[]; from: string; to?: string | null }): Promise<string> {
  return t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${who.platform}::uuid, ${o.from}::date, ${o.to ?? null}::date)
      RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${P}::uuid, 100)`
    for (const p of o.people ?? []) {
      await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${who[p]}::uuid)`
    }
    for (const u of o.units ?? []) {
      await tx`INSERT INTO usage_assignment_target (assignment_id, org_unit_id) VALUES (${a!.id}::uuid, ${unit[u]}::uuid)`
    }
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
    return a!.id
  }) as Promise<string>
}

const sess = (key: string, role: string, orgPath: string): Session =>
  ({ teammateId: who[key], email: `${key}@rd.test`, displayName: key, role, regionId: region, orgPath, issuedAt: new Date().toISOString() }) as Session
const pm = () => sess('pm', 'developer', 'default.ops')
const finMgr = () => sess('mgr', 'manager', 'default.fin')
const platform = () => sess('platform', 'platform-admin', 'default')

async function call<T>(h: Handler, o: Parameters<typeof routeEvent>[0]): Promise<T> {
  return (await h(routeEvent(o))) as T
}

interface Line {
  assignment_id: string
  units: string[]
  named_count: number
  covered_count: number
  from_day: string
  to_day: string | null
  people: number
  cost_usd: string | null
}
interface Freshness {
  state: 'current' | 'updating' | 'behind'
  as_of: string | null
}
interface Detail {
  budget: { window_cost_usd: string }
  lane_coverage: { assigned_usd: string; assigned_people: number }
  team: {
    members: Array<{ display_name: string; cost_usd: string }>
    assigned: Line[]
    assigned_other: { assignments: number; cost_usd: string } | null
    assigned_usd: string
    assigned_people: number
    assigned_freshness: Freshness | null
  }
}
interface Report {
  budget: { window_cost_usd: string }
  contribution: {
    named: Array<{ display_name: string; cost_usd: string }>
    remainder: { cost_usd: string }
    assigned: Line[]
    assigned_usd: string
    assigned_people: number
    assigned_freshness: Freshness | null
    rows_total_usd: string
  }
}
const report = (session: Session) =>
  call<Report>(projectReportGet, { method: 'GET', session, params: { code: 'P' }, query: RANGE })

async function rollupCaughtUp(): Promise<void> {
  for (let pass = 0; ; pass++) {
    await runUsageRollup(t.db)
    const [w] = await t.client<{ n: number }[]>`
      SELECT ((SELECT count(*) FROM usage_rollup_rebuild) + (SELECT count(*) FROM usage_rollup_refresh))::int AS n`
    if (w!.n === 0) break
    if (pass >= 20) throw new Error('the usage rollup did not catch up within 20 runs')
  }
  await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
  await t.client`INSERT INTO worker_run (worker_name, status, started_at, finished_at)
    VALUES ('usage-rollup', 'success', now(), now())`
}
const detail = (session: Session) =>
  call<Detail>(projectGet, { method: 'GET', session, params: { code: 'P' }, query: RANGE })
const csvOf = async (session: Session) =>
  (await call<string>(teamExportGet, { method: 'GET', session, params: { code: 'P' }, query: RANGE }))
    .trim()
    .split('\n')
    .map((l) => l.replace(/^"([^",]*;[^",]*)",/, '$1,'))

const SMALL_AMOUNT = /(^|[^\d.])10\.42/

const bigLine = (costUsd: string | null): Line => ({
  assignment_id: big,
  units: ['Unit eng'],
  named_count: 1,
  covered_count: 7,
  from_day: D0,
  to_day: D1,
  people: 7,
  cost_usd: costUsd,
})
const smallLine = (costUsd: string | null): Line => ({
  assignment_id: small,
  units: [],
  named_count: 2,
  covered_count: 2,
  from_day: D0,
  to_day: null,
  people: 2,
  cost_usd: costUsd,
})

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  resetReportCache()
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('rd', 'Readers') RETURNING id::text AS id`
  region = r!.id
  await addUnit('default', 'default', null)
  for (const code of ['fin', 'ops', 'eng', 'hr']) await addUnit(code, `default.${code}`, unit.default!)

  await addPerson('platform', 'default', 'platform-admin')
  await grantReportAccess(t.client, who.platform!)
  await addPerson('pm', 'ops')
  await addPerson('mgr', 'fin', 'manager')
  await addPerson('m1', 'ops')
  await addPerson('s1', 'ops')
  await addPerson('o1', 'ops', 'developer', false)
  await addPerson('c1', 'eng')
  for (const k of ['e1', 'e2', 'e3', 'e4', 'e5']) await addPerson(k, 'eng', 'developer', false)
  await addPerson('f1', 'fin', 'developer', false)
  await addPerson('f2', 'fin', 'developer', false)
  await addPerson('h1', 'hr', 'developer', false)
  await addPerson('h2', 'hr')

  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('P', 'h-P', 'Project P', 'internal', ${region}::uuid, ${unit.ops}::uuid)
    RETURNING id::text AS id`
  P = p!.id
  for (const [key, role] of [['pm', 'manager'], ['m1', 'member'], ['c1', 'member'], ['mgr', 'member']] as const) {
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${P}::uuid, ${who[key]}::uuid, tstzrange(now() - interval '60 days', NULL), ${role})`
  }

  await restOfDay('m1', D0, 40, P)
  await restOfDay('c1', D0, 30, P)
  await restOfDay('c1', D1, 50)
  await restOfDay('c1', D2, 120)
  await restOfDay('s1', D0, 9)
  await restOfDay('h2', D0, 4)
  for (const k of ['e1', 'e2', 'e3', 'e4', 'e5']) await providerDay(k, D0, 10)
  await providerDay('f1', D0, 7.13)
  await providerDay('f2', D0, 3.29)
  await providerDay('o1', D0, 5.5)
  await providerDay('h1', D0, 2)

  big = await assign({ units: ['eng'], people: ['s1'], from: D0, to: D1 })
  small = await assign({ people: ['f1', 'f2'], from: D0 })

  await buildUsageRollup(t.db)
  await rollupCaughtUp()
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('the project page', () => {
  it('counts assigned usage in the project figure and says how much, from how many people', async () => {
    const d = await detail(pm())
    expect(d.budget.window_cost_usd).toBe('189.42')
    expect(d.lane_coverage).toMatchObject({ assigned_usd: '119.42', assigned_people: 9 })
    expect(d.team).toMatchObject({ assigned_usd: '119.42', assigned_people: 9 })
  })

  it('lists members by what they tagged themselves, never an assigned person, and the table foots', async () => {
    const d = await detail(pm())
    const members = [...d.team.members].sort((a, b) => a.display_name.localeCompare(b.display_name))
    expect(members.map((m) => [m.display_name, m.cost_usd])).toEqual([
      ['Person c1', '30.00'],
      ['Person m1', '40.00'],
    ])
    const rows = members.reduce((a, m) => a + Number(m.cost_usd), 0)
    expect(rows + Number(d.team.assigned_usd)).toBeCloseTo(Number(d.budget.window_cost_usd), 6)
    const body = JSON.stringify(d)
    for (const k of ['e1', 'e5', 's1', 'f1', 'f2']) {
      expect(body, k).not.toContain(`Person ${k}`)
      expect(body, k).not.toContain(`${k}@rd.test`)
      expect(body, k).not.toContain(who[k]!)
    }
  })

  it('one line per assignment; a small group\'s amount is not in the response without the people-scope grant, nor readable from it', async () => {
    const d = await detail(pm())
    expect(d.team.assigned).toHaveLength(2)
    expect(d.team.assigned).toEqual(expect.arrayContaining([bigLine(null), smallLine(null)]))
    expect(JSON.stringify(d)).not.toMatch(SMALL_AMOUNT)
    expect(d.team.assigned_other).toBeNull()
    expect(d.team.assigned_usd).toBe('119.42')
  })

  it('the same line carries its amount for a viewer whose people-scope grant covers everyone in it', async () => {
    const d = await detail(finMgr())
    expect(d.team.assigned).toEqual([bigLine('109.00'), smallLine('10.42')])
    expect(d.team.assigned.reduce((a, l) => a + Number(l.cost_usd), 0)).toBeCloseTo(Number(d.team.assigned_usd), 6)
  })
})

describe('assigned usage part of which has no price', () => {
  const mark = async (tokens: number) => {
    await t.client`UPDATE usage_rollup_daily SET unpriced_tokens = ${tokens} WHERE teammate_id = ${who.s1!}::uuid AND basis = 'assigned'`
    resetReportCache()
  }

  it('each amount says so itself, on both pages, and a withheld one says nothing', async () => {
    await mark(500)
    try {
      const seen = (await detail(finMgr())).team
      expect(seen.assigned).toEqual([{ ...bigLine('109.00'), lower_bound: true }, smallLine('10.42')])
      expect(seen).toMatchObject({ assigned_usd: '119.42', assigned_lower_bound: true })
      const withheld = (await detail(pm())).team
      expect(withheld.assigned).toEqual(expect.arrayContaining([bigLine(null), smallLine(null)]))
      expect(withheld).toMatchObject({ assigned_usd: '119.42', assigned_lower_bound: true })
      const c = (await report(platform())).contribution
      expect(c).toMatchObject({ assigned_usd: '119.42', assigned_lower_bound: true })
      expect(c.named.some((n) => 'lower_bound' in n)).toBe(false)
    } finally {
      await mark(0)
    }
    expect((await detail(finMgr())).team).not.toHaveProperty('assigned_lower_bound')
  })
})

describe("the project's people export", () => {
  it('is one row for all assigned usage when any amount is hidden from the viewer, and still adds up', async () => {
    const lines = await csvOf(pm())
    const assigned = lines.filter((l) => l.startsWith('Assigned'))
    expect(assigned).toHaveLength(1)
    expect(assigned[0]).toMatch(/^Assigned usage \(2 assignments\); as of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC,,119\.42,/)
    expect(lines.join('\n')).not.toMatch(SMALL_AMOUNT)
    const total = lines.slice(1).reduce((a, l) => a + Number(l.split(',')[2]), 0)
    expect(total).toBeCloseTo(189.42, 6)
  })

  it('is one row per assignment when the viewer may see every amount; no assigned person is named', async () => {
    const lines = await csvOf(finMgr())
    const assigned = lines.filter((l) => l.startsWith('Assigned'))
    expect(assigned).toHaveLength(2)
    expect(assigned[0]).toMatch(/^Assigned: Everyone in Unit eng and 1 named person \(7 people\); as of [0-9: -]+ UTC,,109\.00,/)
    expect(assigned[1]).toMatch(/^Assigned: 2 named people \(2 people\); as of [0-9: -]+ UTC,,10\.42,/)
    expect(assigned[0]!.split(',').at(-1)).toBe(D1)
    const csv = lines.join('\n')
    for (const k of ['e1', 's1', 'f1', 'f2']) expect(csv, k).not.toContain(`${k}@rd.test`)
  })
})

describe('the project report', () => {
  it('the people list foots with one assigned subtotal and names nobody an assignment covers', async () => {
    const r = await report(platform())
    const c = r.contribution
    expect(r.budget.window_cost_usd).toBe('189.42')
    expect(c.rows_total_usd).toBe('189.42')
    expect(c).toMatchObject({ assigned_usd: '119.42', assigned_people: 9 })
    const named = c.named.reduce((a, n) => a + Number(n.cost_usd), 0)
    expect(named + Number(c.remainder.cost_usd) + Number(c.assigned_usd)).toBeCloseTo(189.42, 6)
    expect(named + Number(c.remainder.cost_usd)).toBeCloseTo(70, 6)
    expect(c.named.find((n) => n.display_name === 'Person c1')?.cost_usd).toBe('30.00')
    for (const k of ['e1', 's1', 'f1', 'f2']) expect(c.named.map((n) => n.display_name)).not.toContain(`Person ${k}`)
    expect(c.assigned).toEqual([bigLine('109.00'), smallLine('10.42')])
  })
})

describe('the worklist', () => {
  interface Worklist {
    sessions: unknown[]
    unaccounted: Array<{ day: string; cost_usd: string }>
  }
  const worklist = (key: string, orgPath: string) =>
    call<Worklist>(untaggedGet, { method: 'GET', session: sess(key, 'developer', orgPath) })

  it('usage an assignment placed is not a to-do; what is still on no project is', async () => {
    expect((await worklist('s1', 'default.ops')).unaccounted).toEqual([])
    const c1 = (await worklist('c1', 'default.eng')).unaccounted
    expect(c1.map((u) => [u.day, Number(u.cost_usd)])).toEqual([[D2, 120]])
    const h2 = (await worklist('h2', 'default.hr')).unaccounted
    expect(h2.map((u) => [u.day, Number(u.cost_usd)])).toEqual([[D0, 4]])
  })
})

describe('Business Unit figures', () => {
  it('the project row marks its assigned part and the people from other units; the rollup agrees with the lane', async () => {
    const spend = (await completeProjectSpend(t.db, WINDOW, { projectIds: [P] })).get(P)!
    expect(spend.costUsd).toBeCloseTo(189.42, 6)
    expect(spend.assignedUsd).toBeCloseTo(119.42, 6)
    expect(spend.assignedPeople).toBe(9)
    expect(spend.assignedOtherUnitPeople).toBe(8)

    const scope = sql`p.cost_owning_unit_id = ${unit.ops}::uuid`
    const view = await completeProjectAxisPopulation(t.db, WINDOW, { scope })
    const rollup = await completeProjectAxisPopulation(t.db, WINDOW, { scope, source: 'rollup' })
    expect(rollup).toEqual(view)
    const row = view.find((x) => x.projectId === P)!
    expect(row.costUsd).toBeCloseTo(189.42, 6)
    expect(row).toMatchObject({ assignedPeople: 9, assignedOtherUnitPeople: 8 })
    expect(row.assignedUsd).toBeCloseTo(119.42, 6)
  })

  it("a unit's share of a project, read from the rollup, is what the lane says its own rows on that project come to", async () => {
    const eng = await fetchCostCentreProjectShare(t.db, unit.eng!, WINDOW)
    const fin = await fetchCostCentreProjectShare(t.db, unit.fin!, WINDOW)
    const ops = await fetchCostCentreProjectShare(t.db, unit.ops!, WINDOW)
    expect(eng.get(P)).toBeCloseTo(50, 6)
    expect(fin.get(P)).toBeCloseTo(10.42, 6)
    expect(ops.has(P)).toBe(false)

    for (const code of ['ops', 'eng', 'fin', 'hr']) {
      const share = await fetchCostCentreProjectShare(t.db, unit[code]!, WINDOW)
      const lane = await t.client<{ project_id: string; usd: string }[]>`
        SELECT u.project_id::text AS project_id, SUM(u.cost_usd)::text AS usd
          FROM v_resolved_usage_current u
         WHERE u.cost_owning_unit_id = ${unit[code]}::uuid AND u.project_id IS NOT NULL
           AND u.ts_event >= ${WINDOW.startIso}::timestamptz AND u.ts_event < ${WINDOW.endIso}::timestamptz
         GROUP BY u.project_id`
      expect([...share.keys()].sort(), code).toEqual(lane.map((r) => r.project_id).sort())
      for (const r of lane) expect(share.get(r.project_id), code).toBeCloseTo(Number(r.usd), 6)
    }
  })

  it('"from other units" follows where each person sits today', async () => {
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${who.f1}::uuid`
    try {
      const moved = (await completeProjectSpend(t.db, WINDOW, { projectIds: [P] })).get(P)!
      expect(moved.assignedPeople).toBe(9)
      expect(moved.assignedOtherUnitPeople).toBe(7)
      expect(moved.assignedUsd).toBeCloseTo(119.42, 6)
    } finally {
      await t.client`UPDATE teammate SET org_unit_id = ${unit.fin}::uuid WHERE id = ${who.f1}::uuid`
    }
    const back = (await completeProjectSpend(t.db, WINDOW, { projectIds: [P] })).get(P)!
    expect(back.assignedOtherUnitPeople).toBe(8)
  })

  it('assigned provider usage stays in the person\'s own unit and the terms beside each burn still close', async () => {
    const ids = [unit.ops!, unit.eng!, unit.fin!, unit.hr!]
    const res = await completeCostCentreProjectResiduals(t.db, ids, WINDOW)
    const of = (code: string) => res.get(unit[code]!)!

    expect(of('eng')).toMatchObject({ burnUsd: 50, foreignProjectUsd: 50, ingestOnlyUsd: 0, notBrokenDownUsd: 0, notBrokenDownPeople: 0, offCentreUsd: 0 })
    expect(of('eng').memberUntaggedUsd).toBeCloseTo(120, 6)

    expect(of('fin').burnUsd).toBeCloseTo(10.42, 6)
    expect(of('fin').foreignProjectUsd).toBeCloseTo(10.42, 6)
    expect(of('fin')).toMatchObject({ ingestOnlyUsd: 0, notBrokenDownUsd: 0, memberUntaggedUsd: 0 })

    expect(of('ops')).toMatchObject({ burnUsd: 5.5, ingestOnlyUsd: 5.5, notBrokenDownUsd: 5.5, notBrokenDownPeople: 1, foreignProjectUsd: 0, memberUntaggedUsd: 0 })
    expect(of('ops').offCentreUsd).toBeCloseTo(189.42, 6)

    expect(of('hr')).toMatchObject({ burnUsd: 2, ingestOnlyUsd: 2, notBrokenDownUsd: 2, notBrokenDownPeople: 1, foreignProjectUsd: 0, memberUntaggedUsd: 4 })

    for (const code of ['ops', 'eng', 'fin', 'hr']) {
      const [own] = await t.client<{ usd: string }[]>`
        SELECT COALESCE(SUM(u.cost_usd), 0)::text AS usd
          FROM v_resolved_usage_current u JOIN project p ON p.id = u.project_id
         WHERE u.cost_owning_unit_id = ${unit[code]}::uuid AND p.cost_owning_unit_id = ${unit[code]}::uuid
           AND u.ts_event >= ${WINDOW.startIso}::timestamptz AND u.ts_event < ${WINDOW.endIso}::timestamptz`
      const x = of(code)
      expect(Number(own!.usd) + x.foreignProjectUsd + x.untaggedUsd + x.ingestOnlyUsd, code).toBeCloseTo(x.burnUsd, 6)
    }
  })

  it('the tagged rate counts what the person placed, not what an assignment placed for them', async () => {
    const card = await fetchOverSoftCap(t.db, await costCentreRosterScope(t.db, unit.eng!), WINDOW)
    expect(card.over.map((r) => r.teammateId)).toEqual([who.c1])
    const c1 = card.over[0]!
    expect(c1.unallocatedUsd).toBeCloseTo(120, 6)
    expect(c1.taggedRate).toBeCloseTo(0.15, 6)
  })

  it("each unit's people: assigned usage stays in the person's unit and is its own part, never tagged", async () => {
    const got = await fetchUnitPeopleUsage(t.db, platform(), [unit.ops!, unit.eng!, unit.fin!, unit.hr!], WINDOW)
    const of = (code: string) => got.get(unit[code]!)!
    const money = (code: string) => {
      const u = of(code)
      return [u.totalUsd, u.ownTagUsd, u.ownDefaultUsd, u.assignedUsd, u.notBrokenDownUsd].map((n) => Math.round(n * 100) / 100)
    }
    expect(money('ops')).toEqual([54.5, 40, 0, 9, 5.5])
    expect(money('eng')).toEqual([250, 30, 0, 100, 120])
    expect(money('fin')).toEqual([10.42, 0, 0, 10.42, 0])
    expect(money('hr')).toEqual([6, 0, 0, 0, 6])

    expect(of('ops')).toMatchObject({ peopleWithUsage: 3, peopleSignedIn: 2, peopleNoAmount: 0, canAssign: true })
    expect(of('eng')).toMatchObject({ peopleWithUsage: 6, peopleSignedIn: 1, peopleNoAmount: 0, canAssign: true })
    expect(of('fin')).toMatchObject({ peopleWithUsage: 2, peopleSignedIn: 0, peopleNoAmount: 0, canAssign: true })
    expect(of('hr')).toMatchObject({ peopleWithUsage: 2, peopleSignedIn: 1, peopleNoAmount: 0, canAssign: true })

    const all = ['ops', 'eng', 'fin', 'hr'].reduce((sum, code) => sum + of(code).totalUsd, 0)
    expect(all).toBeCloseTo(189.42 + 131.5, 6)
    const assigned = ['ops', 'eng', 'fin', 'hr'].reduce((sum, code) => sum + of(code).assignedUsd, 0)
    expect(assigned).toBeCloseTo(119.42, 6)
    const ownTag = ['ops', 'eng', 'fin', 'hr'].reduce((sum, code) => sum + of(code).ownTagUsd, 0)
    expect(ownTag).toBeCloseTo(70, 6)
  })

  it("Finance's project overlay weights the bill by people's own tags: nothing an assignment placed is charged to the project", async () => {
    const [billed] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM actual_spend
       WHERE teammate_id IN (${who.f1}::uuid, ${who.f2}::uuid) AND NOT chargeback_exempt`
    expect(Number(billed!.usd)).toBeGreaterThan(0)
    const [overlay] = await t.client<{ on_project: string; no_project: string }[]>`
      SELECT COALESCE(SUM(charge_usd) FILTER (WHERE project_id IS NOT NULL), 0)::text AS on_project,
             COALESCE(SUM(charge_usd) FILTER (WHERE project_id IS NULL), 0)::text AS no_project
        FROM v_finance_project_overlay
       WHERE teammate_id IN (${who.f1}::uuid, ${who.f2}::uuid)`
    expect(Number(overlay!.on_project)).toBe(0)
    expect(Number(overlay!.no_project)).toBeCloseTo(Number(billed!.usd), 6)
  })
})

describe("the readers' project filter", () => {
  type Row = { teammate_id: string; ts: string; project_id: string | null; basis: string; assignment_id: string | null; cost_usd: string } & Record<string, unknown>
  const rowsWhere = async (lane: 'v_resolved_usage' | 'v_resolved_usage_current', where: ReturnType<typeof sql>): Promise<Row[]> => [
    ...(await t.db.execute<Row>(sql`
      SELECT u.teammate_id::text AS teammate_id, u.ts_event::text AS ts, u.project_id::text AS project_id,
             u.basis, u.assignment_id::text AS assignment_id, u.cost_usd::text AS cost_usd
        FROM ${sql.raw(lane)} u
       WHERE ${where}
       ORDER BY 1, 2, 3, 4, 5, 6`)),
  ]

  for (const lane of ['v_resolved_usage', 'v_resolved_usage_current'] as const) {
    it(`${lane}: one project, several, a set the query works out, and "any project" each return what the plain filter returns`, async () => {
      const other = '9a1e0000-0000-4000-8000-00000000dead'
      const plainOne = await rowsWhere(lane, sql`u.project_id = ${P}::uuid`)
      expect(new Set(plainOne.map((r) => r.teammate_id)).size).toBe(10)
      expect(new Set(plainOne.filter((r) => r.basis === 'assigned').map((r) => r.teammate_id)).size).toBe(9)
      expect(await rowsWhere(lane, laneOnProjectsSql([P]))).toEqual(plainOne)
      expect(await rowsWhere(lane, laneOnProjectsSql([other, P]))).toEqual(plainOne)
      expect(await rowsWhere(lane, laneOnProjectsSql([other]))).toEqual([])
      expect(await rowsWhere(lane, laneOnProjectsSql([]))).toEqual([])
      expect(await rowsWhere(lane, laneOnProjectArraySql(sql`ARRAY(SELECT id FROM project WHERE code = 'P')`))).toEqual(plainOne)
      expect(await rowsWhere(lane, laneOnAnyProjectSql())).toEqual(await rowsWhere(lane, sql`u.project_id IS NOT NULL`))
    })
  }
})

describe('the project pages read assigned usage from the daily rollup', () => {
  beforeAll(async () => {
    await rollupCaughtUp()
  }, 120_000)

  const alertTotal = async () => (await completeProjectSpend(t.db, WINDOW)).get(P)!
  const cents = (usd: number) => usd.toFixed(2)
  const fresh = async () => {
    resetReportCache()
    return { page: await detail(pm()), rep: await report(platform()), csv: await csvOf(finMgr()) }
  }

  it('caught up: every part of the page total is the budget alert\'s, to the cent, and the note is a quiet "as of"', async () => {
    const alert = await alertTotal()
    const page = await completeOneProjectSpend(t.db, P, WINDOW, ONE_PROJECT_PAGE)
    expect(page).toEqual(alert)
    expect(cents(alert.costUsd)).toBe('189.42')

    const { page: d, rep } = await fresh()
    expect(d.budget.window_cost_usd).toBe(cents(alert.costUsd))
    expect(rep.budget.window_cost_usd).toBe(cents(alert.costUsd))
    expect(rep.contribution.rows_total_usd).toBe(cents(alert.costUsd))
    for (const f of [d.team.assigned_freshness, rep.contribution.assigned_freshness]) {
      expect(f?.state).toBe('current')
      expect(f?.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    }
  })

  const NOW_ISO = new Date().toISOString()
  const TO_NOW = { startIso: WINDOW.startIso, endIso: NOW_ISO }
  const totalsOn = async (w: { startIso: string; endIso: string }) => {
    const rollup = await projectTotalsBasis(t.db, NOW_ISO, w)
    expect(rollup).not.toBeNull()
    return {
      totals: await completeProjectSpend(t.db, w, { projectIds: [P], rollup }),
      daily: await completeProjectDailySpend(t.db, w, { projectIds: [P], rollup }),
    }
  }

  it('caught up: the project totals and their sparklines from the rollup are the live ones, to the cent', async () => {
    for (const w of [WINDOW, TO_NOW]) {
      const live = {
        totals: await completeProjectSpend(t.db, w, { projectIds: [P] }),
        daily: await completeProjectDailySpend(t.db, w, { projectIds: [P] }),
      }
      expect(await totalsOn(w)).toEqual(live)
    }
    expect(cents((await totalsOn(WINDOW)).totals.get(P)!.costUsd)).toBe('189.42')
    const fresh = await projectTotalsFreshness(t.db, [P], WINDOW)
    expect(fresh.get(P)?.state).toBe('current')
    expect(fresh.get(P)?.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('the burn card\'s tagged days from the series scan are the tagged-days read, day for day, and the series is the pair\'s', async () => {
    const a = { startIso: `${D2}T00:00:00.000Z`, endIso: WINDOW.endIso }
    const fromD1 = { startIso: `${D1}T00:00:00.000Z`, endIso: WINDOW.endIso }
    for (const opts of [ONE_PROJECT_PAGE, {}]) {
      // why(invariant): the project has 189.42 in the whole window, 50 of it from D1 on and nothing on D2, so a merged read that lost or doubled the money of the shorter window fails here.
      for (const [page, burn, usd] of [[a, WINDOW, '0.00'], [fromD1, WINDOW, '50.00'], [WINDOW, a, '189.42'], [WINDOW, fromD1, '189.42']] as const) {
        const [sa, sb, tagged, mix] = await projectSeriesPairAndTaggedDays(t.db, P, page, burn, opts)
        const [pa, pb] = await projectModelSeriesPair(t.db, P, page, burn, opts)
        expect(cents(mix.reduce((sum, m) => sum + Number(m.cost_usd), 0))).toBe(usd)
        expect(mix).toEqual(await projectModelMix(t.db, P, page, opts))
        expect(sa).toEqual(pa)
        expect(sb).toEqual(pb)
        expect([...tagged].sort()).toEqual([...(await projectTaggedDays(t.db, P, burn, opts))].sort())
      }
    }
    const [, series, tagged] = await projectSeriesPairAndTaggedDays(t.db, P, a, WINDOW, ONE_PROJECT_PAGE)
    expect(series.length).toBeGreaterThan(0)
    expect(tagged.size).toBeGreaterThan(0)
    expect([...tagged].every((d) => d >= D0 && d <= D2)).toBe(true)
  })

  it('with a member gate that starts between the two windows, the combined read matches the separate reads (both series and the tagged days) in both orders, while a late tag is in the lane but not yet in the rollup', async () => {
    const early = { startIso: `${D0}T00:00:00.000Z`, endIso: WINDOW.endIso }
    const late = { startIso: `${D1}T00:00:00.000Z`, endIso: WINDOW.endIso }
    const gated = {
      ...ONE_PROJECT_PAGE,
      own: { settledThrough: D2, todayUtc: day(0), spanStart: D1, members: [who.c1!], archiveFloor: null },
    }
    const [row] = await t.client<{ computed_at: string }[]>`
      SELECT computed_at::text AS computed_at FROM unaccounted_usage
       WHERE teammate_id = ${who.c1!}::uuid AND day = ${D2}::date AND project_id IS NULL`
    await t.client`UPDATE unaccounted_usage SET project_id = ${P}::uuid, project_basis = 'person-tag', computed_at = now()
      WHERE teammate_id = ${who.c1!}::uuid AND day = ${D2}::date AND project_id IS NULL`
    try {
      expect([...(await projectTaggedDays(t.db, P, late, {}))]).toContain(D2)
      expect([...(await projectTaggedDays(t.db, P, late, gated))]).not.toContain(D2)
      for (const [page, burn] of [[early, late], [late, early]] as const) {
        const [sa, sb, tagged, mix] = await projectSeriesPairAndTaggedDays(t.db, P, page, burn, gated)
        const [pa, pb] = await projectModelSeriesPair(t.db, P, page, burn, gated)
        // why(invariant): the money by model is what its own window reads alone, under the same gate, so it adds up to the page's total even while a late tag is not in the rollup yet.
        expect(mix).toEqual(await projectModelMix(t.db, P, page, gated))
        expect(sa).toEqual(pa)
        expect(sb).toEqual(pb)
        expect([...tagged].sort()).toEqual([...(await projectTaggedDays(t.db, P, burn, gated))].sort())
      }
    } finally {
      await t.client`UPDATE unaccounted_usage SET project_id = NULL, project_basis = NULL, computed_at = ${row!.computed_at}::timestamptz
        WHERE teammate_id = ${who.c1!}::uuid AND day = ${D2}::date AND project_id = ${P}::uuid`
      await rollupCaughtUp()
    }
  })

  it('takes the rollup only inside the width the last sweep regenerated (issue 751)', async () => {
    const w = { startIso: `${day(-50)}T00:00:00.000Z`, endIso: NOW_ISO }
    const [saved] = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
    try {
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
      expect(await projectTotalsBasis(t.db, NOW_ISO, w)).toBeNull()
      await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})`
      expect(await projectTotalsBasis(t.db, NOW_ISO, w)).not.toBeNull()
    } finally {
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
      if (saved) await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'wide-days', ${saved.value})`
    }
  })

  it("the caller's share reads as its total does: a late write is in neither until the next run, never in the share alone", async () => {
    const basis = await projectTotalsBasis(t.db, NOW_ISO, WINDOW)
    expect(basis).not.toBeNull()
    const share = async (b: typeof basis) =>
      (await completeTeammateProjectSpend(t.db, who.c1!, WINDOW, b)).get(P) ?? 0
    const total = async () => (await completeProjectSpend(t.db, WINDOW, { projectIds: [P], rollup: basis })).get(P)!.costUsd
    const before = { share: await share(basis), total: await total() }
    expect(before.share).toBeCloseTo(await share(null), 2)

    await t.client`UPDATE unaccounted_usage SET cost_usd = cost_usd + 250, computed_at = now()
      WHERE teammate_id = ${who.c1!}::uuid AND day = ${D0}::date AND project_id = ${P}::uuid`
    try {
      expect(await share(null)).toBeCloseTo(before.share + 250, 2)
      expect(await share(basis)).toBeCloseTo(before.share, 2)
      expect(await total()).toBeCloseTo(before.total, 2)
      expect(await share(basis)).toBeLessThanOrEqual(await total())
      await rollupCaughtUp()
      expect(await share(basis)).toBeCloseTo(before.share + 250, 2)
      expect(await total()).toBeCloseTo(before.total + 250, 2)
    } finally {
      await t.client`UPDATE unaccounted_usage SET cost_usd = cost_usd - 250, computed_at = now()
        WHERE teammate_id = ${who.c1!}::uuid AND day = ${D0}::date AND project_id = ${P}::uuid`
      await rollupCaughtUp()
    }
    expect(await share(basis)).toBeCloseTo(before.share, 2)
  })

  it('reads live where the rollup cannot serve: beyond its refresh horizon, or no whole settled day', async () => {
    const old = { startIso: `${day(-80)}T00:00:00.000Z`, endIso: `${day(-70)}T00:00:00.000Z` }
    expect(await projectTotalsBasis(t.db, NOW_ISO, old)).toBeNull()
    const todayOnly = { startIso: `${day(0)}T00:00:00.000Z`, endIso: NOW_ISO }
    expect(await projectTotalsBasis(t.db, NOW_ISO, todayOnly)).toBeNull()
  })

  it('pastHorizon: a window older than the horizon or the swept width takes the rollup only on the opt-in, and the other checks still stand', async () => {
    const old = { startIso: `${day(-80)}T00:00:00.000Z`, endIso: NOW_ISO }
    expect(await projectTotalsBasis(t.db, NOW_ISO, old)).toBeNull()
    expect(await projectTotalsBasis(t.db, NOW_ISO, old, { pastHorizon: true })).not.toBeNull()

    const [saved] = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
    try {
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'wide-days'`
      const swept = { startIso: `${day(-50)}T00:00:00.000Z`, endIso: NOW_ISO }
      expect(await projectTotalsBasis(t.db, NOW_ISO, swept)).toBeNull()
      expect(await projectTotalsBasis(t.db, NOW_ISO, swept, { pastHorizon: true })).not.toBeNull()
    } finally {
      if (saved) await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'wide-days', ${saved.value})`
    }

    await t.client`SELECT request_rollup_rebuild('test:everyone-old', NULL::uuid[], ${day(-70)}::date, ${day(-69)}::date, NULL, 'test')`
    try {
      expect(await projectTotalsBasis(t.db, NOW_ISO, old, { pastHorizon: true })).toBeNull()
      expect(
        await projectTotalsBasis(t.db, NOW_ISO, { startIso: `${day(-60)}T00:00:00.000Z`, endIso: NOW_ISO }, { pastHorizon: true }),
      ).not.toBeNull()
    } finally {
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'test:everyone-old'`
    }

    const marker = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
    try {
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete'`
      expect(await projectTotalsBasis(t.db, NOW_ISO, old, { pastHorizon: true })).toBeNull()
    } finally {
      if (marker[0]) await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', ${marker[0].value})`
    }
  })

  it('reads live when the rollup holds none of the window\'s settled days (emptied, its marker kept)', async () => {
    const early = { startIso: `${D0}T00:00:00.000Z`, endIso: `${D2}T00:00:00.000Z` }
    expect(await projectTotalsBasis(t.db, NOW_ISO, early)).not.toBeNull()
    const rollback = new Error('rollback')
    await expect(
      t.db.transaction(async (tx) => {
        await tx.execute(sql`DELETE FROM usage_rollup_daily WHERE day >= ${D0}::date AND day < ${D2}::date`)
        const [later] = [...(await tx.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM usage_rollup_daily`))]
        expect(later!.n, 'the fixture must keep rollup rows after the window').toBeGreaterThan(0)
        expect(await projectTotalsBasis(tx, NOW_ISO, early)).toBeNull()
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(await projectTotalsBasis(t.db, NOW_ISO, early)).not.toBeNull()
  })

  it('/me/projects/summary: each card is the live total of its month, with one line for the page', async () => {
    type Summary = {
      projects: { id: string; mtd_cost_usd: string; spark: { day: string; cost_usd: string }[]; totals_freshness?: unknown }[]
      totals_freshness: { state: string; as_of: string | null } | null
    }
    const now = new Date()
    const months = {
      current: monthToDateWindow(now),
      last: calendarMonthWindow(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15))),
    }
    for (const period of ['current', 'last'] as const) {
      const res = await call<Summary>(projectsSummaryGet, { method: 'GET', session: pm(), query: { period } })
      const card = res.projects.find((c) => c.id === P)
      expect(card).toBeDefined()
      const w = period === 'last' ? months.last : { ...months.current, endIso: `${day(0)}T00:00:00.000Z` }
      if (Date.parse(w.endIso) <= Date.parse(w.startIso)) continue
      const live = (await completeProjectSpend(t.db, w, { projectIds: [P] })).get(P)?.costUsd ?? 0
      const liveDaily = (await completeProjectDailySpend(t.db, w, { projectIds: [P] })).get(P) ?? []
      expect(card!.mtd_cost_usd).toBe(cents(live))
      expect(card!.spark.filter((d) => Number(d.cost_usd) !== 0)).toEqual(
        liveDaily.filter((d) => d.costUsd !== 0).map((d) => ({ day: d.day, cost_usd: d.costUsd.toFixed(2) })),
      )
      expect(card!.totals_freshness).toBeUndefined()
      if (res.totals_freshness) expect(res.totals_freshness.state).toBe('current')
    }
  })

  it("today's usage is read live beside the rollup's settled days: nothing twice, nothing missed", async () => {
    const today = day(0)
    await restOfDay('m1', today, 3, P)
    try {
      const live = (await completeProjectSpend(t.db, TO_NOW, { projectIds: [P] })).get(P)!
      const split = (await totalsOn(TO_NOW)).totals.get(P)!
      expect(split).toEqual(live)
      expect(cents(split.costUsd)).toBe(cents((await completeProjectSpend(t.db, WINDOW, { projectIds: [P] })).get(P)!.costUsd + 3))
      const spark = (await totalsOn(TO_NOW)).daily.get(P)!
      expect(spark.find((d) => d.day === today)?.costUsd).toBe(3)
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE day = ${today}::date`
    }
  })

  it('a run that left slices for the next (the per-run cap): "updating", until a run takes them', async () => {
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'slices-deferred', now()::text)`
    try {
      expect((await projectTotalsFreshness(t.db, [P], WINDOW)).get(P)?.state).toBe('updating')
    } finally {
      await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = 'slices-deferred'`
    }
    expect((await projectTotalsFreshness(t.db, [P], WINDOW)).get(P)?.state).toBe('current')
  })

  it('a rebuild for everyone waiting on the days (a Microsoft price set): the totals are read live', async () => {
    await t.client`SELECT request_rollup_rebuild('test:everyone', NULL::uuid[], ${D0}::date, ${D1}::date, NULL, 'test')`
    try {
      expect(await projectTotalsBasis(t.db, NOW_ISO, WINDOW)).toBeNull()
      expect(await projectTotalsBasis(t.db, NOW_ISO, { startIso: `${D2}T00:00:00.000Z`, endIso: WINDOW.endIso })).not.toBeNull()
    } finally {
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'test:everyone'`
    }
  })

  it("/me/usage: a project row's total is the live one and the breakdown says how current it is", async () => {
    type Usage = {
      where_it_went: {
        rows: { project_id: string; project_total_usd?: string; totals_freshness?: unknown }[]
        totals_freshness: { state: string; as_of: string | null } | null
      }
    }
    const m1 = sess('m1', 'developer', 'default.ops')
    const res = await call<Usage>(myUsageGet, { method: 'GET', session: m1, query: { from: D0, to: D2 } })
    const row = res.where_it_went.rows.find((r) => r.project_id === P)
    expect(row).toBeDefined()
    expect(row!.project_total_usd).toBe(cents((await completeProjectSpend(t.db, WINDOW, { projectIds: [P] })).get(P)!.costUsd))
    expect(row!.totals_freshness).toBeUndefined()
    expect(res.where_it_went.totals_freshness?.state).toBe('current')
  })

  it('caught up: the people table, the model mix and the activity mix are the live ones', async () => {
    const live = await completeProjectPeople(t.db, P, WINDOW)
    const page = await completeProjectPeople(t.db, P, WINDOW, ONE_PROJECT_PAGE)
    expect(page.members).toEqual(live.members)
    const line = (a: (typeof live.assigned)[number]) => ({ ...a, lastEvent: a.lastEvent?.slice(0, 10) })
    expect(page.assigned.map(line)).toEqual(live.assigned.map(line))
    expect(await projectModelMix(t.db, P, WINDOW, ONE_PROJECT_PAGE)).toEqual(await projectModelMix(t.db, P, WINDOW))
    const byActivity = (rows: Awaited<ReturnType<typeof projectSpendByActivity>>) =>
      [...rows].sort((a, b) => String(a.activity).localeCompare(String(b.activity)))
    expect(byActivity(await projectSpendByActivity(t.db, P, WINDOW, ONE_PROJECT_PAGE))).toEqual(
      byActivity(await projectSpendByActivity(t.db, P, WINDOW)),
    )
  })

  it('a project no assignment places anything on has no note', async () => {
    const [q] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES ('Q', 'h-Q', 'Project Q', 'internal', ${region}::uuid, ${unit.ops}::uuid)
      RETURNING id::text AS id`
    expect(await projectAssignedFreshness(t.db, q!.id, WINDOW)).toBeNull()
    expect(
      await projectAssignedFreshness(t.db, P, { startIso: `${day(-60)}T00:00:00.000Z`, endIso: `${day(-50)}T00:00:00.000Z` }),
    ).toBeNull()
  })

  it('work waiting for other days is not this page\'s "updating"', async () => {
    await t.client`SELECT request_rollup_rebuild('test:old-days', ARRAY[${who.f1}::uuid], ${day(-90)}::date, ${day(-80)}::date, NULL, 'test')`
    try {
      expect((await projectAssignedFreshness(t.db, P, WINDOW))?.state).toBe('current')
      await t.client`SELECT request_rollup_rebuild('test:old-days', ARRAY[${who.f1}::uuid], ${day(-90)}::date, ${D0}::date, NULL, 'test')`
      expect((await projectAssignedFreshness(t.db, P, WINDOW))?.state).toBe('updating')
    } finally {
      await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'test:old-days'`
    }
  })

  it('a change not in the rollup yet: "updating" on both pages and in the file; what a person tags shows at once', async () => {
    await assign({ people: ['h2'], from: D0 })
    expect(cents((await alertTotal()).costUsd)).toBe('193.42')
    let now = await fresh()
    expect(cents((await totalsOn(WINDOW)).totals.get(P)!.costUsd)).toBe('189.42')
    expect((await projectTotalsFreshness(t.db, [P], WINDOW)).get(P)?.state).toBe('updating')
    expect(now.page.budget.window_cost_usd).toBe('189.42')
    expect(now.page.team.assigned_freshness?.state).toBe('updating')
    expect(now.rep.budget.window_cost_usd).toBe('189.42')
    expect(now.rep.contribution.assigned_freshness?.state).toBe('updating')
    const assignedRows = now.csv.filter((l) => l.startsWith('Assigned'))
    expect(assignedRows.length).toBeGreaterThan(0)
    expect(assignedRows.every((l) => l.includes('a change is still being worked in; as of '))).toBe(true)

    await restOfDay('m1', D1, 5, P)
    now = await fresh()
    expect(now.page.budget.window_cost_usd).toBe('194.42')
    expect(now.page.team.members.find((m) => m.display_name === 'Person m1')?.cost_usd).toBe('45.00')
    expect(now.page.team.assigned_usd).toBe('119.42')
    expect(now.page.team.assigned_freshness?.state).toBe('updating')

    await rollupCaughtUp()
    const alert = await alertTotal()
    expect(cents(alert.costUsd)).toBe('198.42')
    expect(await completeOneProjectSpend(t.db, P, WINDOW, ONE_PROJECT_PAGE)).toEqual(alert)
    expect((await totalsOn(WINDOW)).totals.get(P)).toEqual(alert)
    expect((await projectTotalsFreshness(t.db, [P], WINDOW)).get(P)?.state).toBe('current')
    now = await fresh()
    expect(now.page.budget.window_cost_usd).toBe('198.42')
    expect(now.page.team).toMatchObject({ assigned_usd: '123.42', assigned_people: 10 })
    expect(now.page.team.assigned_freshness?.state).toBe('current')
    expect(now.rep.budget.window_cost_usd).toBe('198.42')
    expect(now.rep.contribution.assigned_freshness?.state).toBe('current')
  })

  it("a covered person's own tag is a change being worked in: \"updating\" until the rollup has rebuilt the day", async () => {
    const before = await alertTotal()
    const [row] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${who.c1}::uuid AND day = ${D1}::date`
    await t.db.transaction((tx) =>
      tagUnaccountedTx(tx as never, who.c1!, row!.id, { setProject: true, projectVal: P, setActivity: false, activityVal: null }),
    )
    expect(cents((await alertTotal()).costUsd)).toBe(cents(before.costUsd))
    expect(
      [...(await t.client`SELECT people::text[] AS people, first_day::text AS first, last_day::text AS last, tool FROM usage_rollup_rebuild`)],
    ).toEqual([{ people: [who.c1], first: D1, last: D1, tool: null }])
    let now = await fresh()
    expect(now.page.budget.window_cost_usd).toBe(cents(before.costUsd + 50))
    expect(now.page.team.assigned_freshness?.state).toBe('updating')
    expect(now.rep.contribution.assigned_freshness?.state).toBe('updating')

    await rollupCaughtUp()
    now = await fresh()
    expect(now.page.budget.window_cost_usd).toBe(cents(before.costUsd))
    expect(now.page.team.assigned_freshness?.state).toBe('current')
    expect(await completeOneProjectSpend(t.db, P, WINDOW, ONE_PROJECT_PAGE)).toEqual(await alertTotal())

    const [own] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id = ${who.m1}::uuid AND day = ${D0}::date`
    await t.db.transaction((tx) =>
      tagUnaccountedTx(tx as never, who.m1!, own!.id, { setProject: true, projectVal: P, setActivity: false, activityVal: null }),
    )
    expect([...(await t.client`SELECT 1 FROM usage_rollup_rebuild`)]).toEqual([])
  })

  it('a worker that has not run for over half an hour: "behind", with when it last ran', async () => {
    await t.client`UPDATE worker_run SET started_at = now() - interval '2 hours', finished_at = now() - interval '2 hours'
                    WHERE worker_name = 'usage-rollup'`
    const { page, rep, csv } = await fresh()
    for (const f of [page.team.assigned_freshness, rep.contribution.assigned_freshness]) {
      expect(f?.state).toBe('behind')
      expect(Date.now() - Date.parse(f!.as_of!)).toBeGreaterThan(110 * 60_000)
    }
    expect(csv.filter((l) => l.startsWith('Assigned')).every((l) => l.includes('these figures are behind; last updated'))).toBe(true)
    await assign({ people: ['o1'], from: D0 })
    expect((await projectAssignedFreshness(t.db, P, WINDOW))?.state).toBe('behind')
    expect((await projectTotalsFreshness(t.db, [P], WINDOW)).get(P)?.state).toBe('behind')
  })

  it('a rollup that has never been built: "updating", with no time to give', async () => {
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup'`
    expect(await projectAssignedFreshness(t.db, P, WINDOW)).toEqual({ state: 'updating', asOf: null })
    expect((await projectTotalsFreshness(t.db, [P], WINDOW)).get(P)).toEqual({ state: 'updating', asOf: null })
    expect(await projectTotalsBasis(t.db, new Date().toISOString(), WINDOW)).toBeNull()
  })
})

describe('hidden lines beside shown ones', () => {
  const split = (d: Detail) => ({
    shown: d.team.assigned.filter((l) => l.cost_usd !== null),
    hidden: d.team.assigned.filter((l) => l.cost_usd === null),
  })

  it('under five people behind the hidden lines: no line carries an amount; five or more: they are one amount', async () => {
    await buildUsageRollup(t.db)
    await rollupCaughtUp()
    const before = await detail(pm())
    expect(before.team.assigned.map((l) => l.assignment_id)).toContain(big)
    expect(before.team.assigned.length).toBeGreaterThan(1)
    expect(split(before).shown).toEqual([])
    expect(before.team.assigned_other).toBeNull()
    const fileBefore = (await csvOf(pm())).filter((l) => l.startsWith('Assigned'))
    expect(fileBefore).toHaveLength(1)
    expect(fileBefore[0]).toMatch(/^Assigned usage \(\d+ assignments\)/)

    await assign({ people: ['h1'], from: D0 })
    await rollupCaughtUp()
    const d = await detail(pm())
    const { shown, hidden } = split(d)
    expect(shown.map((l) => l.assignment_id)).toEqual([big])
    expect(hidden.length).toBeGreaterThanOrEqual(2)
    expect(hidden.every((l) => l.covered_count < 5)).toBe(true)
    expect(d.team.assigned_other?.assignments).toBe(hidden.length)
    expect(Number(shown[0]!.cost_usd) + Number(d.team.assigned_other!.cost_usd)).toBeCloseTo(Number(d.team.assigned_usd), 2)

    const file = (await csvOf(pm())).filter((l) => l.startsWith('Assigned'))
    expect(file).toHaveLength(2)
    expect(file[0]).toMatch(/^Assigned: Everyone in Unit eng and 1 named person /)
    expect(file[1]).toContain(`Assigned: other assignments (${hidden.length} assignments)`)
    expect(file[1]!.split(',')[2]).toBe(d.team.assigned_other!.cost_usd)

    const all = await report(platform())
    expect(all.contribution.assigned.every((l) => l.cost_usd !== null)).toBe(true)
  })
})
