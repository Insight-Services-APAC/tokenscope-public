// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import { leverWindow, runFinopsLevers, snapshotPerson } from '../../../server/finops/snapshot'
import { fetchCatalog } from '../../../server/usage/insights'
import { FOCUS_COLUMNS } from '../../../server/finops/focus-csv'
import opportunitiesHandler from '../../../server/api/v1/finops/opportunities.get'
import exportHandler from '../../../server/api/v1/finops/export.get'
import projectHandler from '../../../server/api/v1/finops/projects/[id].get'
import personHandler from '../../../server/api/v1/finops/people/[id].get'
import { detailBody } from '../../unit/finops/campaign-ui-fixture'
import type {
  OpportunitiesBody,
  PersonOpportunitiesBody,
  ProjectOpportunitiesBody,
} from '../../../shared/finops/opportunities'

let t: TestDb
let regionId = ''
let otherRegionId = ''
const ids: Record<string, string> = {}
let bigProject = ''
let smallProject = ''
const day = resolveServerClock(new Date()).settledThrough

const sess = (key: string, role: string): Session =>
  ({
    teammateId: ids[key]!,
    email: `${key}@f.test`,
    displayName: key,
    role,
    regionId,
    orgPath: 'f',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session
const call = async <T>(
  h: unknown,
  s: Session,
  opts: { params?: Record<string, string>; query?: Record<string, string> } = {},
) =>
  (await (h as (e: unknown) => Promise<unknown>)(
    routeEvent({ method: 'GET', session: s, ...opts }),
  )) as T
const finops = () => sess('fin', 'developer')

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (code, display_name) VALUES ('fr', 'FinOps Region')`
  ;[{ id: regionId }] = await t.client<
    { id: string }[]
  >`SELECT id::text AS id FROM region WHERE code='fr'`
  otherRegionId = (
    await t.client<
      { id: string }[]
    >`INSERT INTO region (code, display_name) VALUES ('fr2', 'FinOps Other Region') RETURNING id::text AS id`
  )[0]!.id
  for (const code of ['big', 'small']) {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, ${code}::ltree, ${code}, ${'Unit ' + code}, 'bu', true)`
  }
  const units = Object.fromEntries(
    (
      await t.client<
        { code: string; id: string }[]
      >`SELECT code, id::text AS id FROM org_unit WHERE code IN ('big','small')`
    ).map((u) => [u.code, u.id]),
  )
  // why(invariant): a team inside a Business Unit is not a Business Unit; its people count under the unit that owns the cost.
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'big.squad'::ltree, 'squad', 'Squad in big', 'team', false)`
  units.squad = (await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = 'squad'`)[0]!.id
  const people: [string, string, string][] = [
    ['p1', 'developer', 'big'],
    ['p2', 'developer', 'big'],
    ['p3', 'developer', 'big'],
    ['p4', 'developer', 'big'],
    ['p5', 'developer', 'squad'],
    ['p6', 'developer', 'small'],
    ['fin', 'developer', 'big'],
    ['plat', 'platform-admin', 'big'],
    ['reg', 'admin', 'big'],
    ['mgr', 'manager', 'big'],
    ['dev', 'developer', 'big'],
  ]
  for (const [n, [key, role, unit]] of people.entries()) {
    const id = `9a1e0000-0000-4000-8000-0000000f${String(n + 1).padStart(4, '0')}`
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES (${id}::uuid, ${'oid-' + key}, ${key + '@f.test'}, ${'Person ' + key}, ${regionId}::uuid, ${units[unit]!}::uuid, ${role}, true)`
    ;[{ id: ids[key] }] = await t.client<
      { id: string }[]
    >`SELECT id::text AS id FROM teammate WHERE email=${key + '@f.test'}`
  }
  await grantReportAccess(t.client, ids.fin!, 'finops')
  const mkProject = async (code: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
        VALUES (${code}, ${'h' + code}, ${'Project ' + code}, 'internal', ${regionId}::uuid, ${units.big!}::uuid) RETURNING id::text AS id`
    )[0]!.id
  bigProject = await mkProject('FOBIG')
  smallProject = await mkProject('FOSMALL')

  const start = `${day}T00:00:00.000Z`
  const end = new Date(Date.parse(start) + 86_400_000).toISOString()
  for (const key of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) {
    await t.client`INSERT INTO attribution_aggregate
        (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
      VALUES ('teammate', ${ids[key]!}::uuid, ${start}::timestamptz, ${end}::timestamptz, 'day', 'claude-code', 'claude-opus-4-8', 'output', 'repl_main_thread', 100000, 100, 1)`
    const project = ['p1', 'p2', 'p3', 'p4', 'p5'].includes(key) ? bigProject : smallProject
    await t.client`INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      VALUES (${day}::date, ${ids[key]!}::uuid, ${regionId}::uuid, ${units[key === 'p6' ? 'small' : 'big']!}::uuid, ${project}::uuid,
              'claude-code', 'claude-opus-4-8', 'provider-usage', 'own-tag', 50, 0, 1)`
  }
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('finops-levers worker', () => {
  it('shows nothing for a day the worker has not finished', async () => {
    const stopped = await runFinopsLevers(t.db, { budgetMs: -1 })
    expect(stopped).toMatchObject({ leverDay: day, people: 0, remaining: 6 })
    await t.client`
      INSERT INTO finops_lever_day (day, teammate_id, project_id, spend_usd, combined_low_usd, combined_high_usd)
      VALUES (${day}::date, ${ids.p1!}::uuid, NULL, 100, 5, 10)`
    const body = await call<OpportunitiesBody>(opportunitiesHandler, finops())
    expect(body.clock.leverDay).toBeNull()
    expect(body.history).toEqual([])
    await t.client`DELETE FROM finops_lever_day`
  })

  it('writes one row per person and one per project they spent on, and is done after one pass', async () => {
    const first = await runFinopsLevers(t.db)
    expect(first).toMatchObject({ leverDay: day, people: 6, projectRows: 6, peopleFailed: 0, remaining: 0 })
    const [run] = await t.client<{ people: number; total: string }[]>`
      SELECT people, history->>'total' AS total FROM finops_lever_run WHERE day = ${day}::date`
    expect(run!.people).toBe(6)
    expect(Number(run!.total)).toBeGreaterThan(0)
    const again = await runFinopsLevers(t.db)
    expect(again.people).toBe(0)
    const [person] = await t.client<
      { spend_usd: string; r1_high_usd: string; r1_low_usd: string }[]
    >`
      SELECT spend_usd::text, r1_high_usd::text, r1_low_usd::text FROM finops_lever_day
       WHERE teammate_id = ${ids.p1!}::uuid AND project_id IS NULL`
    expect(Number(person!.spend_usd)).toBe(100)
    expect(Number(person!.r1_high_usd)).toBeGreaterThan(0)
    expect(Number(person!.r1_low_usd)).toBeCloseTo(Number(person!.r1_high_usd) / 2, 4)
    const [proj] = await t.client<{ spend_usd: string }[]>`
      SELECT spend_usd::text FROM finops_lever_day WHERE teammate_id = ${ids.p1!}::uuid AND project_id = ${bigProject}::uuid`
    expect(Number(proj!.spend_usd)).toBe(50)
  })

  // why(invariant): a day is shown only once every pending person was tried in one run, and anyone still pending for the shown day (a failed snapshot, or someone whose first usage arrived after the run) is warned about in every view that holds them, in the export and on their own page.
  it('runs the whole completion table: budget out, a failure then budget out, some failed, a retry fixing one then out of time, a retry still failing, usage arriving late, a clean retry', async () => {
    try {
      await completionTable()
    } finally {
      await t.client`DELETE FROM attribution_aggregate WHERE scope_id = ${ids.dev!}::uuid`
      await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ${ids.dev!}::uuid`
      await t.client`DELETE FROM finops_lever_day WHERE teammate_id = ${ids.dev!}::uuid`
      await runFinopsLevers(t.db)
    }
    const [run] = await t.client<{ people: number }[]>`SELECT people FROM finops_lever_run WHERE day = ${day}::date`
    expect(run!.people).toBe(6)
  })

  it("queues a person by the same window the snapshot reads: its first and last day in, the days either side out", async () => {
    const { firstDay } = leverWindow(day)
    const dayStart = (d: string) => `${d}T00:00:00.000Z`
    const shift = (d: string, n: number) => new Date(Date.parse(dayStart(d)) + n * 86_400_000).toISOString().slice(0, 10)
    const queued = async (usageDay: string) => {
      await t.client`INSERT INTO attribution_aggregate
          (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
        VALUES ('teammate', ${ids.dev!}::uuid, ${dayStart(usageDay)}::timestamptz, ${dayStart(shift(usageDay, 1))}::timestamptz, 'day', 'claude-code', 'claude-opus-4', 'output', 'repl_main_thread', 1000, 1, 1)`
      try {
        return (await runFinopsLevers(t.db, { budgetMs: -1 })).remaining
      } finally {
        await t.client`DELETE FROM attribution_aggregate WHERE scope_id = ${ids.dev!}::uuid`
      }
    }
    expect(await queued(shift(firstDay, -1))).toBe(0)
    expect(await queued(firstDay)).toBe(1)
    expect(await queued(day)).toBe(1)
    expect(await queued(shift(day, 1))).toBe(0)
  })

  it('never queues or shows a provisional enrolment stand-in, whose claimed email is unverified', async () => {
    const standIn = '9a1e0000-0000-4000-8000-0000000f0099'
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active, provisional)
      SELECT ${standIn}::uuid, ${'provisional:' + standIn}, 'stand-in@f.test', 'Stand-in', region_id, org_unit_id, 'developer', true, true
        FROM teammate WHERE id = ${ids.dev!}::uuid`
    await t.client`INSERT INTO attribution_aggregate
        (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
      VALUES ('teammate', ${standIn}::uuid, ${day}::date::timestamp AT TIME ZONE 'UTC', (${day}::date + 1)::timestamp AT TIME ZONE 'UTC', 'day', 'claude-code', 'claude-opus-4', 'output', 'repl_main_thread', 1000, 100, 1)`
    try {
      expect((await runFinopsLevers(t.db, { budgetMs: -1 })).remaining).toBe(0)
      expect((await call<OpportunitiesBody>(opportunitiesHandler, finops())).peoplePending).toBe(0)
      await expect(call(personHandler, finops(), { params: { id: standIn } })).rejects.toMatchObject({ statusCode: 404 })
    } finally {
      await t.client`DELETE FROM attribution_aggregate WHERE scope_id = ${standIn}::uuid`
      await t.client`DELETE FROM teammate WHERE id = ${standIn}::uuid`
    }
  })

  async function completionTable() {
    await t.client`DELETE FROM finops_lever_day`
    await t.client`DELETE FROM finops_lever_run`
    const failing = (keys: string[]) => {
      const bad = new Set(keys.map((k) => ids[k]!))
      return (async (db, teammateId, d, catalog) => {
        if (bad.has(teammateId)) throw new Error('snapshot failed on purpose')
        return snapshotPerson(db, teammateId, d, catalog)
      }) as typeof snapshotPerson
    }
    const failFirstThenOutOfTime = (async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER)
      throw new Error('snapshot failed on purpose')
    }) as typeof snapshotPerson
    expect(ids.p1! < ids.p2!).toBe(true)
    const fixP1ThenOutOfTime = (async (db, teammateId, d, catalog) => {
      if (teammateId !== ids.p1) throw new Error('snapshot failed on purpose')
      const rows = await snapshotPerson(db, teammateId, d, catalog)
      vi.spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER)
      return rows
    }) as typeof snapshotPerson
    const usageArrivesLateForDev = async () => {
      const start = `${day}T00:00:00.000Z`
      const end = new Date(Date.parse(start) + 86_400_000).toISOString()
      await t.client`INSERT INTO attribution_aggregate
          (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
        VALUES ('teammate', ${ids.dev!}::uuid, ${start}::timestamptz, ${end}::timestamptz, 'day', 'claude-code', 'claude-opus-4-8', 'output', 'repl_main_thread', 100000, 100, 1)`
      await t.client`INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
        SELECT ${day}::date, ${ids.dev!}::uuid, region_id, org_unit_id, ${bigProject}::uuid, 'claude-code', 'claude-opus-4-8', 'provider-usage', 'own-tag', 50, 0, 1
          FROM teammate WHERE id = ${ids.dev!}::uuid`
    }
    const runRow = async () =>
      (await t.client<{ people: number }[]>`SELECT people FROM finops_lever_run WHERE day = ${day}::date`)[0] ?? null
    const screen = (region?: string) =>
      call<OpportunitiesBody>(opportunitiesHandler, finops(), region ? { query: { region } } : {})
    const pendingPage = async (key: string) =>
      !(await call<PersonOpportunitiesBody>(personHandler, finops(), { params: { id: ids[key]! } })).workedOut
    const projectPending = async (id: string) =>
      (await call<ProjectOpportunitiesBody>(projectHandler, finops(), { params: { id } })).peoplePending
    const exported = async () => {
      const lines = (await call<string>(exportHandler, sess('plat', 'platform-admin'))).split('\n').filter(Boolean)
      const lever = FOCUS_COLUMNS.indexOf('x_Lever')
      const incomplete = lines.filter((l) => l.split(',')[lever] === 'incomplete').length
      const [audit] = await t.client<{ rows: number }[]>`
        SELECT (payload->>'rows')::int AS rows FROM audit_event
         WHERE event_type = 'finops-exported' AND actor_teammate_id = ${ids.plat!}::uuid
         ORDER BY ts_recorded DESC, id DESC LIMIT 1`
      return { incomplete, auditCountsDataRows: audit!.rows === lines.length - 1 - incomplete }
    }
    const table: {
      step: string
      before?: () => Promise<void>
      opts: Parameters<typeof runFinopsLevers>[1] | null
      result: Partial<{ people: number; peopleFailed: number; remaining: number; partsFailed: number; firstPartFailure: string }>
      row: { people: number } | null
      shown: boolean
      warned: number
      pendingPages: string[]
      bigProject: number
    }[] = [
      {
        step: 'budget out before anyone',
        opts: { budgetMs: -1 },
        result: { people: 0, peopleFailed: 0, remaining: 6 },
        row: null,
        shown: false,
        warned: 0,
        pendingPages: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'dev'],
        bigProject: 0,
      },
      {
        step: 'a failure, then budget out',
        opts: { snapshot: failFirstThenOutOfTime },
        result: { people: 0, peopleFailed: 1, remaining: 6, partsFailed: 1, firstPartFailure: 'People whose savings failed: 1' },
        row: null,
        shown: false,
        warned: 0,
        pendingPages: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'dev'],
        bigProject: 0,
      },
      {
        step: 'two fail',
        opts: { snapshot: failing(['p1', 'p2']) },
        result: { people: 4, peopleFailed: 2, remaining: 0, partsFailed: 1, firstPartFailure: 'People whose savings failed: 2' },
        row: { people: 4 },
        shown: true,
        warned: 2,
        pendingPages: ['p1', 'p2'],
        bigProject: 2,
      },
      {
        step: 'a retry fixes one, then out of time',
        opts: { snapshot: fixP1ThenOutOfTime },
        result: { people: 1, remaining: 1 },
        row: { people: 4 },
        shown: true,
        warned: 1,
        pendingPages: ['p2'],
        bigProject: 1,
      },
      {
        step: 'retry, one still fails',
        opts: { snapshot: failing(['p2']) },
        result: { people: 0, peopleFailed: 1, remaining: 0 },
        row: { people: 5 },
        shown: true,
        warned: 1,
        pendingPages: ['p2'],
        bigProject: 1,
      },
      {
        step: 'retry, budget out',
        opts: { budgetMs: -1 },
        result: { people: 0, peopleFailed: 0, remaining: 1 },
        row: { people: 5 },
        shown: true,
        warned: 1,
        pendingPages: ['p2'],
        bigProject: 1,
      },
      {
        step: 'clean retry',
        opts: {},
        result: { people: 1, peopleFailed: 0, remaining: 0, partsFailed: 0 },
        row: { people: 6 },
        shown: true,
        warned: 0,
        pendingPages: [],
        bigProject: 0,
      },
      {
        step: 'usage arrives late, before any run',
        before: usageArrivesLateForDev,
        opts: null,
        result: {},
        row: { people: 6 },
        shown: true,
        warned: 1,
        pendingPages: ['dev'],
        bigProject: 1,
      },
      {
        step: 'the next run works it out',
        opts: {},
        result: { people: 1, peopleFailed: 0, remaining: 0 },
        row: { people: 7 },
        shown: true,
        warned: 0,
        pendingPages: [],
        bigProject: 0,
      },
    ]
    for (const s of table) {
      await s.before?.()
      if (s.opts !== null) {
        let result: Awaited<ReturnType<typeof runFinopsLevers>>
        try {
          result = await runFinopsLevers(t.db, s.opts)
        } finally {
          vi.restoreAllMocks()
        }
        expect({ step: s.step, ...result }).toMatchObject({ step: s.step, ...s.result })
      }
      expect({ step: s.step, row: await runRow() }).toEqual({ step: s.step, row: s.row })
      const body = await screen()
      const pages: string[] = []
      for (const k of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'dev']) if (await pendingPage(k)) pages.push(k)
      expect({
        step: s.step,
        shown: body.clock.leverDay === day,
        warned: body.peoplePending,
        inRegion: (await screen(regionId)).peoplePending,
        otherRegion: (await screen(otherRegionId)).peoplePending,
        pendingPages: pages,
        bigProject: await projectPending(bigProject),
        smallProject: await projectPending(smallProject),
        exported: s.shown ? await exported() : null,
      }).toEqual({
        step: s.step,
        shown: s.shown,
        warned: s.warned,
        inRegion: s.warned,
        otherRegion: 0,
        pendingPages: s.pendingPages,
        bigProject: s.bigProject,
        smallProject: 0,
        exported: s.shown ? { incomplete: s.warned > 0 ? 1 : 0, auditCountsDataRows: true } : null,
      })
    }
  }
})

describe('FinOps route guards', () => {
  const routes: [string, unknown, Record<string, string> | undefined][] = [
    ['opportunities', opportunitiesHandler, undefined],
    ['export', exportHandler, undefined],
    ['project', projectHandler, undefined],
    ['person', personHandler, undefined],
  ]
  for (const [name, handler] of routes) {
    it(`${name}: refuses developers, managers and region admins`, async () => {
      const params =
        name === 'project' ? { id: bigProject } : name === 'person' ? { id: ids.p1! } : undefined
      for (const [key, role] of [
        ['dev', 'developer'],
        ['mgr', 'manager'],
        ['reg', 'admin'],
      ] as const) {
        await expect(call(handler, sess(key, role), { params })).rejects.toMatchObject({
          statusCode: 403,
        })
      }
    })
  }
})

describe('Opportunities', () => {
  it('shows ranges, every Business Unit apart and every project, adding up to the headline, and names people', async () => {
    const body = await call<OpportunitiesBody>(opportunitiesHandler, finops())
    expect(body.headline.high).toBeGreaterThan(0)
    expect(body.headline.low).toBeCloseTo(body.headline.high / 2, 4)
    expect(body.units.map((u) => [u.name, u.kind, u.people])).toEqual([
      ['Unit big', 'unit', 5],
      ['Unit small', 'unit', 1],
    ])
    expect(body.history.map((h) => h.day)).toEqual([day])
    expect(body.history[0]!.high).toBeCloseTo(body.headline.high, 4)
    const unitTotal = body.units.reduce((a, u) => a + u.range.high, 0)
    expect(unitTotal).toBeCloseTo(body.headline.high, 4)
    expect(body.projects.map((p) => [p.projectId, p.members]).sort()).toEqual([[bigProject, 5], [smallProject, 1]].sort())
    expect(body.people.map((p) => p.name).sort()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((k) => `Person ${k}`))
  })

  it('answers the same whatever a leftover finops.named_people setting row says', async () => {
    const answers = async () => {
      const [screen, project] = [
        await call<OpportunitiesBody>(opportunitiesHandler, finops()),
        await call<ProjectOpportunitiesBody>(projectHandler, finops(), { params: { id: smallProject } }),
      ]
      return { units: screen.units, projects: screen.projects, people: screen.people, members: project.members }
    }
    const without = await answers()
    try {
      for (const value of [0, 1]) {
        await t.client`DELETE FROM governance_setting WHERE key = 'finops.named_people'`
        await t.client`INSERT INTO governance_setting (key, scope_type, scope_id, value_numeric) VALUES ('finops.named_people', 'platform', NULL, ${value})`
        expect(await answers(), `row = ${value}`).toEqual(without)
      }
    } finally {
      await t.client`DELETE FROM governance_setting WHERE key = 'finops.named_people'`
    }
  })

  it('lets an Admin in too', async () => {
    const body = await call<OpportunitiesBody>(opportunitiesHandler, sess('plat', 'platform-admin'))
    expect(body.clock.leverDay).toBe(day)
  })

  it('exports people by name, and records the export', async () => {
    const exports = () => t.client<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM audit_event WHERE event_type = 'finops-exported' AND actor_teammate_id = ${ids.fin!}::uuid`
    const before = (await exports()).length
    const csv = await call<string>(exportHandler, finops())
    expect(csv.split('\n')[0]).toContain('ChargePeriodStart,ChargePeriodEnd,BillingCurrency')
    expect(csv).toContain('Person p1')
    const after = await exports()
    expect(after).toHaveLength(before + 1)
    expect(after.at(-1)!.payload).toMatchObject({ leverDay: day })
  })

  it('opens a person and records the opening', async () => {
    const before =
      await t.client`SELECT 1 FROM audit_event WHERE event_type = 'finops-person-opened'`
    const body = await call<PersonOpportunitiesBody>(personHandler, finops(), {
      params: { id: ids.p1! },
    })
    expect(body.person.name).toBe('Person p1')
    const after = await t.client<{ subject_id: string }[]>`
      SELECT subject_id::text FROM audit_event WHERE event_type = 'finops-person-opened' ORDER BY ts_recorded, id`
    expect(after.length).toBe(before.length + 1)
    expect(after.at(-1)!.subject_id).toBe(ids.p1)
  })

  it("stores the person's findings with the snapshot: a starved cache gives a cache-hit finding", async () => {
    const start = `${day}T00:00:00.000Z`
    const end = new Date(Date.parse(start) + 86_400_000).toISOString()
    const stored = async () =>
      (
        await t.client<{ findings: { id: string; headline: string; levers: string[] }[] }[]>`
          SELECT findings FROM finops_lever_day WHERE day = ${day}::date AND teammate_id = ${ids.p1!}::uuid AND project_id IS NULL`
      )[0]!.findings.map((f) => f.id)
    const catalog = await fetchCatalog(t.db)
    expect(await stored()).not.toContain('cache-hit-starvation')
    await t.client`INSERT INTO attribution_aggregate
        (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
      VALUES ('teammate', ${ids.p1!}::uuid, ${start}::timestamptz, ${end}::timestamptz, 'day', 'claude-code', 'claude-opus-4', 'input', 'repl_main_thread', 3000000, 45, 1)`
    try {
      await snapshotPerson(t.db, ids.p1!, day, catalog)
      expect(await stored()).toContain('cache-hit-starvation')
    } finally {
      await t.client`DELETE FROM attribution_aggregate WHERE scope_id = ${ids.p1!}::uuid AND token_type = 'input'`
      await snapshotPerson(t.db, ids.p1!, day, catalog)
    }
    expect(await stored()).not.toContain('cache-hit-starvation')
  })

  it("shows the findings stored with the person's snapshot, not ones worked out again", async () => {
    const marker = [
      {
        id: 'stored-marker',
        headline: '98% of your classified spend runs on one model. You wrote it, so you pay.',
        levers: ['R3'],
        range: { low: 1, high: 2 },
      },
    ]
    const [before] = await t.client<{ findings: unknown }[]>`
      SELECT findings FROM finops_lever_day WHERE day = ${day}::date AND teammate_id = ${ids.p1!}::uuid AND project_id IS NULL`
    expect(Array.isArray(before!.findings)).toBe(true)
    await t.client`UPDATE finops_lever_day SET findings = ${JSON.stringify(marker)}::jsonb
      WHERE day = ${day}::date AND teammate_id = ${ids.p1!}::uuid AND project_id IS NULL`
    try {
      const body = await call<PersonOpportunitiesBody>(personHandler, finops(), {
        params: { id: ids.p1! },
      })
      expect(body.findings).toEqual([{ ...marker[0]!, headline: '98% of their classified spend runs on one model. They wrote it, so they pay.' }])
    } finally {
      await t.client`UPDATE finops_lever_day SET findings = ${JSON.stringify(before!.findings)}::jsonb
        WHERE day = ${day}::date AND teammate_id = ${ids.p1!}::uuid AND project_id IS NULL`
    }
  })

  it('shows the members of a project of any size, and records each opening', async () => {
    const opened = () => t.client<{ subject_id: string; actor: string }[]>`
      SELECT subject_id::text, actor_teammate_id::text AS actor FROM audit_event
       WHERE event_type = 'finops-project-opened' ORDER BY ts_recorded, id`
    const before = (await opened()).length
    const big = await call<ProjectOpportunitiesBody>(projectHandler, finops(), {
      params: { id: bigProject },
    })
    expect(big.members.length).toBe(5)
    expect(big.combined.high).toBeGreaterThan(0)
    const small = await call<ProjectOpportunitiesBody>(projectHandler, finops(), {
      params: { id: smallProject },
    })
    expect(small.members.length).toBe(1)
    expect(small.combined.high).toBeGreaterThan(0)
    expect((await opened()).slice(before)).toEqual([
      { subject_id: bigProject, actor: ids.fin },
      { subject_id: smallProject, actor: ids.fin },
    ])
  })

  it('returns 404 for an unknown person and 400 for a bad id', async () => {
    await expect(
      call(personHandler, finops(), { params: { id: '9a1e0000-0000-4000-8000-000000000099' } }),
    ).rejects.toMatchObject({ statusCode: 404 })
    await expect(call(personHandler, finops(), { params: { id: 'nope' } })).rejects.toMatchObject({
      statusCode: 400,
    })
  })
})

describe('campaigns on the FinOps pages', () => {
  const add = async (
    name: string,
    audience: { kind: string; region?: string; unit?: string; project?: string },
    over: { start?: string; decision?: string; archived?: boolean } = {},
  ) => {
    const start = over.start ?? shiftUtcDay(day, -40)
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO finops_campaign (name, ask, owner_teammate_id, lever, measure, target_value, target_day, start_day, decision_day,
                                   audience_kind, audience_region_id, audience_unit_id, audience_project_id, archived_at, archived_by, created_by)
      VALUES (${name}, 'Ask', ${ids.fin!}::uuid, 'R1', 'frontier-share', 0.5, 90, ${start}::date, ${over.decision ?? shiftUtcDay(start, 90)}::date,
              ${audience.kind}, ${audience.region ?? null}::uuid, ${audience.unit ?? null}::uuid, ${audience.project ?? null}::uuid,
              ${over.archived ? new Date().toISOString() : null}::timestamptz, ${over.archived ? ids.fin! : null}::uuid, ${ids.fin!}::uuid)
      RETURNING id::text AS id`
    return row!.id
  }
  const measure = (id: string, avoided: number) => {
    const result = detailBody().result
    result.checkpoints[0]!.avoidedUsdPerMonth = avoided
    return t.client`INSERT INTO finops_campaign_result (campaign_id, computed_through, body)
      VALUES (${id}::uuid, ${day}::date, ${JSON.stringify(result)}::text::jsonb)`
  }
  const unit = async (code: string) =>
    (await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code = ${code} AND region_id = ${regionId}::uuid`)[0]!.id
  let orgCampaign = ''

  beforeAll(async () => {
    orgCampaign = await add('Everyone', { kind: 'organisation' })
    await add('Its unit', { kind: 'unit', unit: await unit('big') }, { start: shiftUtcDay(day, -30) })
    await add('Its region', { kind: 'region', region: regionId }, { start: shiftUtcDay(day, -20) })
    await add('Itself, not started', { kind: 'project', project: bigProject }, { start: shiftUtcDay(day, 10) })
    await add('Another unit', { kind: 'unit', unit: await unit('small') })
    await add('Another region', { kind: 'region', region: otherRegionId })
    await add('Another project', { kind: 'project', project: smallProject })
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${otherRegionId}::uuid, 'big'::ltree, 'big', 'Same path elsewhere', 'bu', true)`
    const [twin] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE region_id = ${otherRegionId}::uuid AND code = 'big'`
    await add('Same path in another region', { kind: 'unit', unit: twin!.id })
    await add('Decided', { kind: 'organisation' }, { start: shiftUtcDay(day, -120) })
    const archived = await add('Archived', { kind: 'organisation' }, { archived: true })
    await measure(orgCampaign, 4123)
    await measure(archived, 99_999)
  })

  it('lists the undecided campaigns that cover where the project sits, latest start first', async () => {
    const body = await call<ProjectOpportunitiesBody>(projectHandler, finops(), { params: { id: bigProject } })
    expect(body.campaigns.map((c) => [c.name, c.audience, c.dayIndex])).toEqual([
      ['Itself, not started', 'This project', null],
      ['Its region', 'FinOps Region', 20],
      ['Its unit', 'Unit big', 30],
      ['Everyone', 'Whole organisation', 40],
    ])
  })

  it('leaves out a campaign whose Business Unit has been retired', async () => {
    const id = await unit('big')
    await t.client`UPDATE org_unit SET retired_at = now() - interval '1 day' WHERE id = ${id}::uuid`
    try {
      const body = await call<ProjectOpportunitiesBody>(projectHandler, finops(), { params: { id: bigProject } })
      expect(body.campaigns.map((c) => c.name)).toEqual(['Itself, not started', 'Its region', 'Everyone'])
    } finally {
      await t.client`UPDATE org_unit SET retired_at = NULL WHERE id = ${id}::uuid`
    }
  })

  it("quotes a campaign's measured saving for the organisation, leaves archived ones out, and none for a region", async () => {
    const org = await call<OpportunitiesBody>(opportunitiesHandler, finops())
    expect(org.measured).toEqual({
      campaigns: 1,
      largest: { campaignId: orgCampaign, name: 'Everyone', day: 30, usdPerMonth: 4123 },
    })
    const region = await call<OpportunitiesBody>(opportunitiesHandler, finops(), { query: { region: regionId } })
    expect(region.measured).toBeNull()
  })
})
