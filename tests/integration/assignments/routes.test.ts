// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import listGet from '../../../server/api/v1/assignments/index.get'
import createPost from '../../../server/api/v1/assignments/index.post'
import previewPost from '../../../server/api/v1/assignments/preview.post'
import oneGet from '../../../server/api/v1/assignments/[id]/index.get'
import onePut from '../../../server/api/v1/assignments/[id]/index.put'
import oneDelete from '../../../server/api/v1/assignments/[id]/index.delete'
import decisionPost from '../../../server/api/v1/assignments/[id]/decision.post'
import endPost from '../../../server/api/v1/assignments/[id]/end.post'
import confirmPost from '../../../server/api/v1/assignments/[id]/confirm.post'
import leavePost from '../../../server/api/v1/assignments/[id]/leave.post'
import storedPreviewPost from '../../../server/api/v1/assignments/[id]/preview.post'
import myAssignmentsGet from '../../../server/api/v1/me/assignments.get'
import defaultGet from '../../../server/api/v1/me/default-project.get'
import defaultPut from '../../../server/api/v1/me/default-project.put'
import projectLinesGet from '../../../server/api/v1/projects/[id]/assignments.get'
import optionsGet from '../../../server/api/v1/assignments/options.get'
import peopleGet from '../../../server/api/v1/assignments/people.get'
import projectsGet from '../../../server/api/v1/assignments/projects.get'

type Handler = (e: H3Event) => unknown

let t: TestDb
const region: Record<'a' | 'b', string> = { a: '', b: '' }
const unit: Record<string, string> = {}
const who: Record<string, string> = {}
const proj: Record<string, string> = {}
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const MISSING = '9a1e0000-0000-4000-8000-00000000dead'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

async function addUnit(k: 'a' | 'b', code: string, path: string, parent: string | null, type = 'bu'): Promise<string> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region[k]}::uuid, ${parent}::uuid, ${path}::ltree, ${code}, ${'Unit ' + code}, ${type}, ${parent !== null})
    RETURNING id::text AS id`
  return r!.id
}

async function addPerson(key: string, k: 'a' | 'b', unitId: string, role = 'developer', signedIn = true): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
    VALUES (${'oid-' + key}, ${key + '@as.test'}, ${key}, ${role}, ${region[k]}::uuid, ${unitId}::uuid, true,
            ${signedIn ? new Date().toISOString() : null}::timestamptz)
    RETURNING id::text AS id`
  who[key] = r!.id
}

async function addProject(code: string, k: 'a' | 'b', cou: string, endedDaysAgo: number | null = null): Promise<void> {
  const end = endedDaysAgo === null ? null : `${day(-endedDaysAgo)}T12:00:00Z`
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
    VALUES (${code}, ${'h-' + code}, ${'Project ' + code}, 'internal', ${region[k]}::uuid, ${cou}::uuid, ${end}::timestamptz)
    RETURNING id::text AS id`
  proj[code] = r!.id
}

async function rollup(p: string, d: string, usd: number, basis: string, project: string | null = null, tool = 'claude-code', assignment: string | null = null) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance,
                                    basis, assignment_id, cost_usd, tokens, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, ${project}::uuid, ${tool}, 'provider-usage',
           ${basis}, ${assignment}::uuid, ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${p}::uuid`
}

const sess = (key: string, role: string, k: 'a' | 'b', orgPath: string): Session =>
  ({ teammateId: who[key], email: `${key}@as.test`, displayName: key, role, regionId: region[k], orgPath, issuedAt: new Date().toISOString() }) as Session
const platform = () => sess('platform', 'platform-admin', 'a', 'default')
const adminA = () => sess('adminA', 'admin', 'a', 'default')
const adminB = () => sess('adminB', 'admin', 'b', 'default')
const mgr = () => sess('mgr', 'manager', 'a', 'default.fin')
const owner = () => sess('owner', 'developer', 'a', 'default.ops')
const pm = () => sess('pm', 'developer', 'a', 'default.ops')
const dev = () => sess('a1', 'developer', 'a', 'default.fin.ap')
const f1 = () => sess('f1', 'developer', 'a', 'default.fin')

interface Problem {
  statusCode: number
  data?: Record<string, unknown>
}
async function call<T>(h: Handler, o: Parameters<typeof routeEvent>[0]): Promise<T> {
  return (await h(routeEvent(o))) as T
}
async function fail(h: Handler, o: Parameters<typeof routeEvent>[0]): Promise<Problem> {
  try {
    await h(routeEvent(o))
  } catch (e) {
    return e as Problem
  }
  throw new Error('expected the route to refuse')
}
const status = async (h: Handler, o: Parameters<typeof routeEvent>[0]) => (await fail(h, o)).statusCode

interface Body {
  shares: Array<{ projectId: string; pct: number }>
  people?: string[]
  units?: string[]
  fromDay: string
  toDay?: string | null
  tools?: string[] | null
}
const create = (session: Session, body: Body) => call<{ id: string; status: string }>(createPost, { method: 'POST', session, body })
interface One {
  id: string
  status: string
  version: number
  replacesId: string | null
  changeId: string | null
  coveredCount: number
  people: Array<{ id: string }>
  toDay: string | null
  shares: Array<{ projectId: string; accepted: boolean }>
  can: Record<string, boolean>
  updating: { daysLeft: number } | null
}
const one = (session: Session, id: string) => call<One>(oneGet, { method: 'GET', session, params: { id } })
const remove = (session: Session, id: string) => call(oneDelete, { method: 'DELETE', session, params: { id } })
const audits = async (type: string, id: string | null = null) =>
  [...(await t.client`SELECT payload FROM audit_event WHERE event_type = ${type}
                        AND (${id}::uuid IS NULL OR subject_id = ${id}::uuid) ORDER BY ts_recorded`)].map(
    (r) => r.payload as Record<string, unknown>,
  )

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  for (const k of ['a', 'b'] as const) {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES (${'as-' + k}, ${'AS ' + k}) RETURNING id::text AS id`
    region[k] = r!.id
  }
  unit.rootA = await addUnit('a', 'default', 'default', null, 'region')
  unit.fin = await addUnit('a', 'fin', 'default.fin', unit.rootA)
  unit.ap = await addUnit('a', 'ap', 'default.fin.ap', unit.fin)
  unit.ops = await addUnit('a', 'ops', 'default.ops', unit.rootA)
  unit.rootB = await addUnit('b', 'default', 'default', null, 'region')
  unit.svc = await addUnit('b', 'svc', 'default.svc', unit.rootB)

  await addPerson('platform', 'a', unit.rootA!, 'platform-admin')
  await addPerson('adminA', 'a', unit.rootA!, 'admin')
  await addPerson('adminB', 'b', unit.rootB!, 'admin')
  await addPerson('mgr', 'a', unit.fin!, 'manager')
  await addPerson('owner', 'a', unit.ops!)
  await addPerson('pm', 'a', unit.ops!)
  await addPerson('f1', 'a', unit.fin!)
  for (const k of ['f2', 'f3', 'f4']) await addPerson(k, 'a', unit.fin!, 'developer', false)
  await addPerson('a1', 'a', unit.ap!)
  await addPerson('o1', 'a', unit.ops!, 'developer', false)
  await addPerson('b1', 'b', unit.svc!, 'developer', false)
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.fin}::uuid, ${who.owner}::uuid)`

  await addProject('R', 'a', unit.fin!)
  await addProject('P', 'a', unit.ops!)
  await addProject('Q', 'b', unit.svc!)
  await addProject('OLD', 'a', unit.fin!, 10)
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj.P}::uuid, ${who.pm}::uuid, tstzrange(now() - interval '60 days', NULL), 'manager')`
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj.R}::uuid, ${who.a1}::uuid, tstzrange(now() - interval '60 days', NULL), 'member')`

  await rollup(who.f1!, day(-20), 10, 'none')
  await rollup(who.f2!, day(-20), 4, 'own-tag', proj.R)
  await rollup(who.f3!, day(-20), 3, 'own-default', proj.R)
  await rollup(who.f4!, day(-20), 6, 'none', null, 'claude-ai')
  await rollup(who.o1!, day(-20), 50, 'none')
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('with the switch off', () => {
  it('every route is 404, before any role check', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    try {
      const id = { id: MISSING }
      const s = platform()
      const calls: Array<[Handler, Parameters<typeof routeEvent>[0]]> = [
        [listGet, { method: 'GET', session: s }],
        [createPost, { method: 'POST', session: s, body: {} }],
        [previewPost, { method: 'POST', session: s, body: {} }],
        [oneGet, { method: 'GET', session: s, params: id }],
        [onePut, { method: 'PUT', session: s, params: id, body: {} }],
        [oneDelete, { method: 'DELETE', session: s, params: id }],
        [decisionPost, { method: 'POST', session: s, params: id, body: {} }],
        [endPost, { method: 'POST', session: s, params: id, body: {} }],
        [confirmPost, { method: 'POST', session: s, params: id }],
        [leavePost, { method: 'POST', session: s, params: id }],
        [storedPreviewPost, { method: 'POST', session: s, params: id }],
        [myAssignmentsGet, { method: 'GET', session: s }],
        [defaultGet, { method: 'GET', session: s }],
        [defaultPut, { method: 'PUT', session: s, body: {} }],
        [projectLinesGet, { method: 'GET', session: s, params: { id: proj.R! } }],
        [optionsGet, { method: 'GET', session: s }],
        [peopleGet, { method: 'GET', session: s, query: { q: 'f1' } }],
        [projectsGet, { method: 'GET', session: s }],
      ]
      for (const [h, o] of calls) expect(await status(h, o)).toBe(404)
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    }
  })
})

describe('create: who may assign whom', () => {
  it('someone with no authority over the people is refused, whoever they name', async () => {
    const body = { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f2!], fromDay: day(-5) }
    for (const s of [dev(), pm(), f1(), adminB()]) {
      const e = await fail(createPost, { method: 'POST', session: s, body })
      expect(e.statusCode).toBe(403)
    }
    expect(await t.client`SELECT 1 FROM usage_assignment`).toHaveLength(0)
  })

  it('a manager assigns their own subtree, and only it', async () => {
    const outside = await fail(createPost, {
      method: 'POST',
      session: mgr(),
      body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f2!, who.o1!], fromDay: day(-5) },
    })
    expect(outside.statusCode).toBe(403)
    expect(outside.data).toMatchObject({ peopleOutside: 1, unitsOutside: 0 })
    expect(
      await status(createPost, { method: 'POST', session: mgr(), body: { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.ops!], fromDay: day(-5) } }),
    ).toBe(403)

    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-5), toDay: day(5), tools: ['claude-office'] })
    expect(a.status).toBe('active')
    const v = await one(mgr(), a.id)
    expect(v.coveredCount).toBe(6)
    expect(v.can).toEqual({ edit: true, end: true, delete: true, decide: false, confirm: false })
    expect(await audits('usage-assignment-created', a.id)).toHaveLength(1)

    const key = 'assignment:' + a.id
    const waiting = async () => (await one(mgr(), a.id)).updating
    expect([...(await t.client`SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`)]).toHaveLength(1)
    expect(await waiting()).not.toBeNull()
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
    expect(await waiting()).toBeNull()
    await t.client`SELECT request_rollup_rebuild(${key}, NULL, ${day(-9)}::date, ${day(0)}::date, NULL, 'test')`
    expect(await waiting()).toEqual({ daysLeft: 10 })
    await t.client`UPDATE usage_rollup_rebuild SET first_day = ${day(-4)}::date, rewind_day = NULL WHERE dedupe_key = ${key}`
    expect(await waiting()).toEqual({ daysLeft: 5 })
    await t.client`UPDATE usage_rollup_rebuild SET rewind_day = ${day(-6)}::date WHERE dedupe_key = ${key}`
    expect(await waiting()).toEqual({ daysLeft: 7 })
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${key}`
    await remove(mgr(), a.id)
  })

  it('a Business Unit owner assigns the people of the unit they own, wherever they sit themselves', async () => {
    const a = await create(owner(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f2!, who.a1!], fromDay: day(-5), tools: ['claude-office'] })
    expect(a.status).toBe('active')
    await remove(owner(), a.id)
    expect(
      await status(createPost, { method: 'POST', session: owner(), body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.o1!], fromDay: day(-5) } }),
    ).toBe(403)
  })

  it('a region admin assigns their region and no other; a platform admin anyone', async () => {
    expect(
      await status(createPost, { method: 'POST', session: adminA(), body: { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.b1!], fromDay: day(-5) } }),
    ).toBe(403)
    const a = await create(adminA(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.o1!], fromDay: day(-5), tools: ['claude-office'] })
    expect(a.status).toBe('active')
    expect(await status(oneGet, { method: 'GET', session: adminB(), params: { id: a.id } })).toBe(404)
    const listB = await call<{ assignments: unknown[] }>(listGet, { method: 'GET', session: adminB() })
    expect(listB.assignments).toEqual([])
    await remove(adminA(), a.id)
    const p = await create(platform(), { shares: [{ projectId: proj.Q!, pct: 100 }], people: [who.b1!, who.o1!], fromDay: day(-5), tools: ['claude-office'] })
    expect(p.status).toBe('active')
    await remove(platform(), p.id)
  })

  it('refuses a start below the floor, an ended project, an unknown tool and a missing project', async () => {
    const base = { people: [who.f2!], fromDay: day(-5) }
    const far = await fail(createPost, { method: 'POST', session: mgr(), body: { ...base, shares: [{ projectId: proj.R!, pct: 100 }], fromDay: day(-900) } })
    expect(far.statusCode).toBe(422)
    expect(far.data?.earliestDay).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(await status(createPost, { method: 'POST', session: mgr(), body: { ...base, shares: [{ projectId: proj.OLD!, pct: 100 }] } })).toBe(422)
    expect(await status(createPost, { method: 'POST', session: mgr(), body: { ...base, shares: [{ projectId: proj.R!, pct: 100 }], tools: ['no-such-tool'] } })).toBe(422)
    expect(await status(createPost, { method: 'POST', session: mgr(), body: { ...base, shares: [{ projectId: MISSING, pct: 100 }] } })).toBe(404)
    expect(await status(createPost, { method: 'POST', session: mgr(), body: { ...base, shares: [{ projectId: proj.R!, pct: 60 }] } })).toBe(400)
    expect(await status(createPost, { method: 'POST', session: mgr(), body: { ...base, shares: [{ projectId: proj.R!, pct: 100 }], fromDay: '2026-02-31' } })).toBe(400)
    expect(await status(createPost, { method: 'POST', session: mgr(), body: { shares: [{ projectId: proj.R!, pct: 100 }], fromDay: day(-5) } })).toBe(400)
  })

  it('a second assignment at the same level for the same days and tool is 409, naming the first', async () => {
    const first = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f3!], fromDay: day(-5), toDay: day(5), tools: ['claude-office'] })
    const e = await fail(createPost, {
      method: 'POST',
      session: owner(),
      body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f3!], fromDay: day(0), tools: ['claude-office'] },
    })
    expect(e.statusCode).toBe(409)
    expect(e.data?.inTheWay).toEqual([first.id])
    expect(await t.client`SELECT 1 FROM usage_assignment WHERE status <> 'deleted' AND id <> ${first.id}::uuid`).toHaveLength(0)
    const other = await create(owner(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f3!], fromDay: day(6), tools: ['claude-office'] })
    await remove(owner(), other.id)
    await remove(mgr(), first.id)
  })

  it('a split over 500 people needs a platform admin', async () => {
    const [big] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type)
      VALUES (${region.a}::uuid, ${unit.fin}::uuid, 'default.fin.big', 'big', 'Unit big', 'bu') RETURNING id::text AS id`
    unit.big = big!.id
    await t.client`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      SELECT 'oid-big-' || g, 'big' || g || '@as.test', 'big ' || g, ${region.a}::uuid, ${big!.id}::uuid, true
        FROM generate_series(1, 501) g`
    const body = {
      shares: [{ projectId: proj.R!, pct: 60 }, { projectId: proj.P!, pct: 40 }],
      units: [big!.id],
      fromDay: day(0),
      tools: ['claude-office'],
    }
    expect(await status(createPost, { method: 'POST', session: mgr(), body })).toBe(422)
    const single = await create(mgr(), { ...body, shares: [{ projectId: proj.R!, pct: 100 }] })
    await remove(mgr(), single.id)
    const split = await create(platform(), body)
    expect(split.status).toBe('active')
    await remove(platform(), split.id)
    await t.client`UPDATE teammate SET is_active = false, org_unit_id = ${unit.rootA}::uuid WHERE entra_oid LIKE 'oid-big-%'`
  })
})

describe('a project the assigner does not run: accept, decline, edit', () => {
  let waiting = ''

  it('waits for the project manager; nothing counts until they accept', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f2!, who.f3!], fromDay: day(-30), toDay: day(30) })
    waiting = a.id
    expect(a.status).toBe('waiting')
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f2}::uuid`).toHaveLength(0)

    const forPm = await call<{ assignments: Array<{ id: string; can: Record<string, boolean> }> }>(listGet, { method: 'GET', session: pm(), query: { view: 'waiting' } })
    expect(forPm.assignments.map((x) => x.id)).toEqual([waiting])
    expect(forPm.assignments[0]!.can).toEqual({ edit: false, end: true, delete: false, decide: true, confirm: false })
    const forDev = await call<{ assignments: unknown[] }>(listGet, { method: 'GET', session: dev(), query: { view: 'waiting' } })
    expect(forDev.assignments).toEqual([])
    expect(await status(oneGet, { method: 'GET', session: dev(), params: { id: waiting } })).toBe(404)

    const [kept] = await t.client<{ lapse_at: string }[]>`SELECT lapse_at::text AS lapse_at FROM usage_assignment WHERE id = ${waiting}::uuid`
    await t.client`UPDATE usage_assignment SET lapse_at = now() - interval '1 minute' WHERE id = ${waiting}::uuid`
    try {
      const late = await call<{ assignments: unknown[] }>(listGet, { method: 'GET', session: pm(), query: { view: 'waiting' } })
      expect(late.assignments).toEqual([])
      const v = await one(pm(), waiting)
      expect(v.can.decide).toBe(false)
      expect(await status(decisionPost, { method: 'POST', session: pm(), params: { id: waiting }, body: { decision: 'accept', version: v.version } })).toBe(409)
    } finally {
      await t.client`UPDATE usage_assignment SET lapse_at = ${kept!.lapse_at}::timestamptz WHERE id = ${waiting}::uuid`
    }
    expect((await one(pm(), waiting)).can.decide).toBe(true)
  })

  it('only a manager of its project, or an admin of its region, decides; and on the version they saw', async () => {
    const v = await one(pm(), waiting)
    for (const s of [mgr(), owner(), dev(), adminB()]) {
      expect(await status(decisionPost, { method: 'POST', session: s, params: { id: waiting }, body: { decision: 'accept', version: v.version } })).toBe(403)
    }
    expect(await status(decisionPost, { method: 'POST', session: pm(), params: { id: waiting }, body: { decision: 'accept', version: v.version + 1 } })).toBe(409)
    const out = await call<{ status: string }>(decisionPost, { method: 'POST', session: pm(), params: { id: waiting }, body: { decision: 'accept', version: v.version } })
    expect(out.status).toBe('active')
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f2}::uuid`).toHaveLength(1)
    expect(await audits('usage-assignment-accepted', waiting)).toHaveLength(1)
    expect(await status(decisionPost, { method: 'POST', session: pm(), params: { id: waiting }, body: { decision: 'decline', version: v.version } })).toBe(409)
  })

  it('an edit needs the version the editor opened, and its assigner or an admin', async () => {
    const v = await one(mgr(), waiting)
    const body = { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f2!, who.f3!], fromDay: day(-30), toDay: day(30) }
    expect(await status(onePut, { method: 'PUT', session: mgr(), params: { id: waiting }, body: { ...body, version: v.version + 7 } })).toBe(409)
    for (const s of [pm(), owner(), dev()]) {
      expect(await status(onePut, { method: 'PUT', session: s, params: { id: waiting }, body: { ...body, version: v.version } })).toBe(403)
    }

    const narrowed = await call<{ status: string }>(onePut, {
      method: 'PUT',
      session: mgr(),
      params: { id: waiting },
      body: { ...body, people: [who.f2!], toDay: day(20), version: v.version },
    })
    expect(narrowed.status).toBe('active')
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f3}::uuid`).toHaveLength(0)

    expect((await one(mgr(), waiting)).version).toBe(v.version + 1)
    const [last] = (await audits('usage-assignment-changed', waiting)).slice(-1)
    expect(last).toMatchObject({ before: { people: expect.any(Array) }, after: { toDay: day(20) }, context: { widened: false, peopleRemoved: [who.f3] } })
  })

  it('one decline declines it all, and frees the days', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f1!], fromDay: day(-30), tools: ['claude-office'] })
    expect(a.status).toBe('waiting')
    const v = await one(pm(), a.id)
    const out = await call<{ status: string }>(decisionPost, { method: 'POST', session: pm(), params: { id: a.id }, body: { decision: 'decline', version: v.version, note: 'not ours' } })
    expect(out.status).toBe('declined')
    expect(await t.client`SELECT 1 FROM usage_assignment_claim WHERE assignment_id = ${a.id}::uuid`).toHaveLength(0)
    expect(await audits('usage-assignment-declined', a.id)).toEqual([expect.objectContaining({ context: expect.objectContaining({ note: 'not ours' }) })])
    expect(
      await status(onePut, {
        method: 'PUT',
        session: mgr(),
        params: { id: a.id },
        body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f1!], fromDay: day(-30), version: v.version + 1 },
      }),
    ).toBe(409)
  })

  it('a project that ended while it waited cannot be accepted, only declined', async () => {
    await addProject('GONE', 'a', unit.ops!)
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${proj.GONE}::uuid, ${who.pm}::uuid, tstzrange(now() - interval '60 days', NULL), 'manager')`
    const a = await create(mgr(), { shares: [{ projectId: proj.GONE!, pct: 100 }], people: [who.f1!], fromDay: day(-30), tools: ['claude-office'] })
    expect(a.status).toBe('waiting')
    await t.client`UPDATE project SET end_date = now() - interval '1 hour' WHERE id = ${proj.GONE}::uuid`
    const v = await one(pm(), a.id)
    const e = await fail(decisionPost, { method: 'POST', session: pm(), params: { id: a.id }, body: { decision: 'accept', version: v.version } })
    expect(e).toMatchObject({ statusCode: 409, data: { projectIds: [proj.GONE] } })
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f1}::uuid`).toHaveLength(0)
    const out = await call<{ status: string }>(decisionPost, { method: 'POST', session: pm(), params: { id: a.id }, body: { decision: 'decline', version: v.version } })
    expect(out.status).toBe('declined')
  })

  describe('a widening edit of an accepted assignment waits, and the accepted version stays', () => {
    const wide = () => ({ shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f2!, who.f3!], fromDay: day(-30), toDay: day(20) })
    const effective = async (key: string) => (await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who[key]!}::uuid`).length
    const propose = async () => {
      const v = await one(mgr(), waiting)
      return await call<{ id: string; status: string; version: number; changeId: string | null }>(onePut, {
        method: 'PUT',
        session: mgr(),
        params: { id: waiting },
        body: { ...wide(), version: v.version },
      })
    }
    const rowStatus = async (id: string) => (await t.client<{ status: string }[]>`SELECT status FROM usage_assignment WHERE id = ${id}::uuid`)[0]?.status

    it('the change is a row of its own: nothing moves, the assignment says a change is waiting', async () => {
      const out = await propose()
      expect(out).toMatchObject({ id: waiting, status: 'active' })
      const changeId = out.changeId!
      expect(changeId).toMatch(/^[0-9a-f-]{36}$/)
      expect(await effective('f2')).toBe(1)
      expect(await effective('f3')).toBe(0)
      const a = await one(mgr(), waiting)
      expect(a).toMatchObject({ status: 'active', changeId, replacesId: null, version: out.version })
      expect(a.people.map((x) => x.id)).toEqual([who.f2])
      const [audit] = (await audits('usage-assignment-change-proposed', waiting)).slice(-1)
      expect(audit).toMatchObject({ context: { changeId, widened: true, peopleAdded: [who.f3] } })

      const forPm = await one(pm(), changeId)
      expect(forPm).toMatchObject({ status: 'waiting', replacesId: waiting, changeId: null, coveredCount: 2 })
      expect(forPm.can).toEqual({ edit: false, end: false, delete: false, decide: true, confirm: false })
      expect((await one(mgr(), changeId)).can).toEqual({ edit: false, end: false, delete: true, decide: false, confirm: false })
      const put = await fail(onePut, { method: 'PUT', session: mgr(), params: { id: changeId }, body: { ...wide(), version: forPm.version } })
      expect(put).toMatchObject({ statusCode: 409, data: { assignmentId: waiting } })
      expect(await status(endPost, { method: 'POST', session: mgr(), params: { id: changeId }, body: {} })).toBe(409)

      const ids = async (s: Session, query: Record<string, string>) =>
        (await call<{ assignments: Array<{ id: string }> }>(listGet, { method: 'GET', session: s, query })).assignments.map((x) => x.id)
      expect(await ids(pm(), { view: 'waiting' })).toEqual([changeId])
      expect(await ids(mgr(), { view: 'all' })).toEqual([waiting])
      expect(await ids(mgr(), { view: 'mine' })).toEqual([waiting])

      const third = await fail(createPost, { method: 'POST', session: mgr(), body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f3!], fromDay: day(0), toDay: day(5) } })
      expect(third).toMatchObject({ statusCode: 409, data: { inTheWay: [waiting] } })
    })

    it('a decline ends only the change', async () => {
      const changeId = (await one(mgr(), waiting)).changeId!
      const before = await one(mgr(), waiting)
      const v = await one(pm(), changeId)
      const out = await call<{ status: string; assignmentId: string }>(decisionPost, { method: 'POST', session: pm(), params: { id: changeId }, body: { decision: 'decline', version: v.version } })
      expect(out).toMatchObject({ status: 'declined', assignmentId: waiting })
      const after = await one(mgr(), waiting)
      expect(after).toMatchObject({ status: 'active', changeId: null, toDay: day(20) })
      expect(after.version).toBe(before.version + 1)
      expect(await effective('f2')).toBe(1)
      expect(await effective('f3')).toBe(0)
      expect(await t.client`SELECT 1 FROM usage_assignment_claim WHERE assignment_id = ${changeId}::uuid`).toHaveLength(0)
      expect(await t.client`SELECT 1 FROM usage_assignment_claim WHERE assignment_id = ${waiting}::uuid`).not.toHaveLength(0)
    })

    it('a newer edit replaces a waiting change; whoever asked, or may delete the assignment, withdraws it', async () => {
      const first = (await propose()).changeId!
      const second = (await propose()).changeId!
      expect(second).not.toBe(first)
      expect(await rowStatus(first)).toBe('deleted')
      expect((await one(mgr(), waiting)).changeId).toBe(second)
      expect(await status(oneDelete, { method: 'DELETE', session: pm(), params: { id: second } })).toBe(403)
      expect(await status(oneDelete, { method: 'DELETE', session: dev(), params: { id: second } })).toBe(403)
      const out = await call<{ status: string; assignmentId: string }>(oneDelete, { method: 'DELETE', session: mgr(), params: { id: second } })
      expect(out).toMatchObject({ status: 'deleted', assignmentId: waiting })
      expect(await one(mgr(), waiting)).toMatchObject({ status: 'active', changeId: null })
      expect(await effective('f2')).toBe(1)
    })

    it('accepted by every project that must, it becomes the assignment; ending the assignment drops a change', async () => {
      const changeId = (await propose()).changeId!
      const v = await one(pm(), changeId)
      const out = await call<{ status: string; assignmentId: string }>(decisionPost, { method: 'POST', session: pm(), params: { id: changeId }, body: { decision: 'accept', version: v.version } })
      expect(out).toMatchObject({ status: 'active', assignmentId: waiting })
      const a = await one(mgr(), waiting)
      expect(a).toMatchObject({ status: 'active', changeId: null })
      expect(a.people.map((x) => x.id).sort()).toEqual([who.f2, who.f3].sort())
      expect(await effective('f2')).toBe(1)
      expect(await effective('f3')).toBe(1)
      expect(await rowStatus(changeId)).toBeUndefined()
      const [audit] = (await audits('usage-assignment-changed', waiting)).slice(-1)
      expect(audit).toMatchObject({ context: { acceptedChangeId: changeId, peopleAdded: [who.f3] } })

      const v2 = await one(mgr(), waiting)
      const later = await call<{ changeId: string | null }>(onePut, { method: 'PUT', session: mgr(), params: { id: waiting }, body: { ...wide(), toDay: day(25), version: v2.version } })
      expect(later.changeId).not.toBeNull()
      await call(endPost, { method: 'POST', session: mgr(), params: { id: waiting }, body: {} })
      expect(await rowStatus(later.changeId!)).toBe('deleted')
      expect((await one(mgr(), waiting)).toDay).toBe(day(0))
      await remove(mgr(), waiting)
      expect(await effective('f2')).toBe(0)
    })
  })
})

describe('end, delete, confirm', () => {
  it('ending: the assigner, the people\'s managers or a manager of its project; not a stranger', async () => {
    const a = await create(adminA(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f4!], fromDay: day(-10), tools: ['claude-office'] })
    expect(await status(endPost, { method: 'POST', session: dev(), params: { id: a.id }, body: {} })).toBe(403)
    expect(await status(endPost, { method: 'POST', session: adminB(), params: { id: a.id }, body: {} })).toBe(403)
    expect(await status(endPost, { method: 'POST', session: pm(), params: { id: a.id }, body: { toDay: day(-3) } })).toBe(403)
    const ended = await call<{ toDay: string }>(endPost, { method: 'POST', session: pm(), params: { id: a.id }, body: {} })
    expect(ended.toDay).toBe(day(0))
    expect(await status(endPost, { method: 'POST', session: adminA(), params: { id: a.id }, body: { toDay: day(-11) } })).toBe(422)
    const earlier = await call<{ toDay: string }>(endPost, { method: 'POST', session: adminA(), params: { id: a.id }, body: { toDay: day(-3) } })
    expect(earlier.toDay).toBe(day(-3))
    const again = await call<{ toDay: string }>(endPost, { method: 'POST', session: mgr(), params: { id: a.id }, body: {} })
    expect(again.toDay).toBe(day(-3))
    expect((await audits('usage-assignment-ended', a.id)).slice(-1)[0]).toMatchObject({ before: { toDay: day(-3) }, after: { toDay: day(-3) }, context: { withdrawn: false } })
    await remove(adminA(), a.id)
  })

  it('ending one that has not started withdraws it', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f4!], fromDay: day(10), tools: ['claude-office'] })
    await call(endPost, { method: 'POST', session: mgr(), params: { id: a.id }, body: {} })
    expect(await status(oneGet, { method: 'GET', session: mgr(), params: { id: a.id } })).toBe(404)
    const [r] = await t.client<{ status: string }[]>`SELECT status FROM usage_assignment WHERE id = ${a.id}::uuid`
    expect(r!.status).toBe('deleted')
  })

  it('deleting: only its assigner or an admin over all its people', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f4!], fromDay: day(-10), tools: ['claude-office'] })
    for (const s of [pm(), owner(), dev(), adminB()]) {
      expect(await status(oneDelete, { method: 'DELETE', session: s, params: { id: a.id } })).toBe(403)
    }
    expect(await one(adminA(), a.id)).toMatchObject({ can: { delete: true, edit: true } })
    await remove(adminA(), a.id)
    expect(await audits('usage-assignment-deleted', a.id)).toHaveLength(1)
    await remove(adminA(), a.id)
    expect(await audits('usage-assignment-deleted', a.id)).toHaveLength(1)
  })

  it('a unit retired since stays with its assignment: nobody names it anew, its assigner and an admin still act', async () => {
    const gone = await addUnit('a', 'gone', 'default.fin.gone', unit.fin!)
    const body = { shares: [{ projectId: proj.R!, pct: 100 }], units: [gone], people: [who.f4!], fromDay: day(-10), toDay: day(10), tools: ['claude-office'] }
    const a = await create(mgr(), body)
    await t.client`UPDATE org_unit SET retired_at = now() WHERE id = ${gone}::uuid`
    const fresh = await fail(createPost, { method: 'POST', session: mgr(), body: { ...body, people: [], fromDay: day(11), toDay: day(20) } })
    expect(fresh).toMatchObject({ statusCode: 403, data: { unitsOutside: 1 } })
    const v = await one(mgr(), a.id)
    const out = await call<{ status: string }>(onePut, { method: 'PUT', session: mgr(), params: { id: a.id }, body: { ...body, toDay: day(5), version: v.version } })
    expect(out.status).toBe('active')
    expect((await one(adminA(), a.id)).can).toMatchObject({ edit: true, delete: true })
    await remove(adminA(), a.id)
    expect(await audits('usage-assignment-deleted', a.id)).toHaveLength(1)
  })

  it('confirm answers the 90-day question for an open assignment, and only for one', async () => {
    const open = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f4!], fromDay: day(-10), tools: ['claude-office'] })
    expect(await status(confirmPost, { method: 'POST', session: pm(), params: { id: open.id } })).toBe(403)
    expect((await one(mgr(), open.id)).can.confirm).toBe(false)
    await t.client`UPDATE usage_assignment SET confirm_due = ${day(1)}::date WHERE id = ${open.id}::uuid`
    expect((await one(mgr(), open.id)).can.confirm).toBe(false)
    await t.client`UPDATE usage_assignment SET confirm_due = ${day(0)}::date WHERE id = ${open.id}::uuid`
    expect((await one(mgr(), open.id)).can.confirm).toBe(true)
    await t.client`UPDATE usage_assignment SET confirm_due = ${day(-3)}::date WHERE id = ${open.id}::uuid`
    expect((await one(mgr(), open.id)).can.confirm).toBe(true)
    const out = await call<{ confirmDue: string }>(confirmPost, { method: 'POST', session: mgr(), params: { id: open.id } })
    expect(out.confirmDue).toBe(day(90))
    await remove(mgr(), open.id)
    const dated = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f4!], fromDay: day(-10), toDay: day(10), tools: ['claude-office'] })
    expect(await status(confirmPost, { method: 'POST', session: mgr(), params: { id: dated.id } })).toBe(409)
    await remove(mgr(), dated.id)
  })
})

describe('the person: their notice, leaving, their default project', () => {
  it('lists every assignment that covers them, and "leave" takes them off it, only themselves', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-10), toDay: day(10) })
    const mine = await call<{ assignments: Array<{ id: string; by: string; viaUnit: string | null; fromDay: string; toDay: string | null }> }>(myAssignmentsGet, { method: 'GET', session: f1() })
    expect(mine.assignments).toEqual([expect.objectContaining({ id: a.id, by: 'mgr', viaUnit: 'Unit fin', fromDay: day(-10), toDay: day(10) })])
    expect((await call<{ assignments: unknown[] }>(myAssignmentsGet, { method: 'GET', session: pm() })).assignments).toEqual([])
    expect(await status(leavePost, { method: 'POST', session: pm(), params: { id: a.id } })).toBe(404)

    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f1}::uuid`).toHaveLength(1)
    expect((await one(mgr(), a.id)).coveredCount).toBe(6)
    await call(leavePost, { method: 'POST', session: f1(), params: { id: a.id } })
    expect((await one(mgr(), a.id)).coveredCount).toBe(5)
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f1}::uuid`).toHaveLength(0)
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f2}::uuid`).toHaveLength(1)
    expect((await call<{ assignments: unknown[] }>(myAssignmentsGet, { method: 'GET', session: f1() })).assignments).toEqual([])
    expect(await audits('usage-assignment-left', a.id)).toHaveLength(1)
    const again = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f1!], fromDay: day(-10), toDay: day(10) })
    expect(again.status).toBe('active')
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f1}::uuid`).toHaveLength(1)
    expect((await call<{ assignments: unknown[] }>(myAssignmentsGet, { method: 'GET', session: f1() })).assignments).toEqual([
      expect.objectContaining({ id: again.id, by: 'mgr', viaUnit: null }),
    ])
    await remove(mgr(), again.id)
    await remove(mgr(), a.id)
  })

  it('someone who left the unit and came back sees one notice, from their first day to their last', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-10), toDay: day(10), tools: ['claude-office'] })
    const mine = async () =>
      (await call<{ assignments: Array<Record<string, unknown>> }>(myAssignmentsGet, { method: 'GET', session: f1() })).assignments
    try {
      await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${who.f1}::uuid`
      expect(await mine()).toEqual([expect.objectContaining({ id: a.id, fromDay: day(-10), toDay: day(-1), viaUnit: 'Unit fin' })])
      expect((await one(mgr(), a.id)).coveredCount).toBe(5)
    } finally {
      await t.client`UPDATE teammate SET org_unit_id = ${unit.fin}::uuid WHERE id = ${who.f1}::uuid`
    }
    expect(await t.client`SELECT 1 FROM usage_assignment_member WHERE assignment_id = ${a.id}::uuid AND teammate_id = ${who.f1}::uuid`).toHaveLength(2)
    expect(await mine()).toEqual([expect.objectContaining({ id: a.id, fromDay: day(-10), toDay: day(10), viaUnit: 'Unit fin' })])
    expect((await one(mgr(), a.id)).coveredCount).toBe(6)
    await remove(mgr(), a.id)
  })

  it('a default project: only one the person may use; set, read, clear', async () => {
    expect(await status(defaultPut, { method: 'PUT', session: dev(), body: { shares: [{ projectId: proj.P!, pct: 100 }] } })).toBe(403)
    expect(await status(defaultPut, { method: 'PUT', session: dev(), body: { shares: [{ projectId: proj.OLD!, pct: 100 }] } })).toBe(403)
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${proj.OLD}::uuid, ${who.a1}::uuid, tstzrange(now() - interval '60 days', NULL), 'member')`
    expect(await status(defaultPut, { method: 'PUT', session: dev(), body: { shares: [{ projectId: proj.OLD!, pct: 100 }] } })).toBe(422)
    await t.client`DELETE FROM project_assignment WHERE project_id = ${proj.OLD}::uuid AND teammate_id = ${who.a1}::uuid`
    expect(await status(defaultPut, { method: 'PUT', session: dev(), body: { shares: [{ projectId: proj.R!, pct: 100 }], tool: 'no-such-tool' } })).toBe(422)
    await call(defaultPut, { method: 'PUT', session: dev(), body: { shares: [{ projectId: proj.R!, pct: 100 }] } })
    const got = await call<{ defaults: Array<{ tool: string; fromDay: string; shares: Array<{ projectId: string; pct: number }> }>; choices: Array<{ projectId: string }> }>(defaultGet, { method: 'GET', session: dev() })
    expect(got.defaults).toEqual([{ tool: '*', fromDay: day(0), shares: [expect.objectContaining({ projectId: proj.R, pct: 100 })] }])
    expect(got.choices.map((c) => c.projectId)).toEqual([proj.R])
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.a1}::uuid AND basis = 'own-default'`).toHaveLength(1)
    expect((await call<{ defaults: unknown[] }>(defaultGet, { method: 'GET', session: f1() })).defaults).toEqual([])

    await call(defaultPut, { method: 'PUT', session: dev(), body: { shares: null } })
    expect((await call<{ defaults: unknown[] }>(defaultGet, { method: 'GET', session: dev() })).defaults).toEqual([])
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.a1}::uuid`).toHaveLength(0)
    expect(await audits('usage-default-set')).toHaveLength(1)
    expect(await audits('usage-default-cleared')).toHaveLength(1)
  })
})

describe('the estimate', () => {
  interface Preview {
    coveredCount: number
    amountsShown: boolean
    wouldCount: Array<{ projectId: string; usd: number }> | null
    staysTagged: number | null
    staysDefault: number | null
    staysAssigned: number | null
    frozen: number | null
    noPriceTools: string[]
    needsAcceptance: string[]
    outsideAuthority: number
    earliestDay: string
  }
  const draft = (session: Session, body: Body & { assignmentId?: string }) => call<Preview>(previewPost, { method: 'POST', session, body })

  it('says what would move and what stays, from the rollup, and writes nothing but its audit row', async () => {
    const before = (await audits('usage-assignment-previewed')).length
    const p = await draft(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-25) })
    expect(p).toMatchObject({
      coveredCount: 6,
      amountsShown: true,
      wouldCount: [{ projectId: proj.R, usd: 16 }],
      staysTagged: 4,
      staysDefault: 3,
      staysAssigned: 0,
      frozen: 0,
      needsAcceptance: [],
      outsideAuthority: 0,
      noPriceTools: [],
    })
    await rollup(who.f1!, day(-3), 0, 'none', null, 'copilot-agent')
    try {
      const unpriced = await draft(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-25) })
      expect(unpriced).toMatchObject({ wouldCount: [{ projectId: proj.R, usd: 16 }], noPriceTools: ['copilot-agent'] })
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE tool = 'copilot-agent'`
    }
    const split = await draft(mgr(), {
      shares: [{ projectId: proj.P!, pct: 40 }, { projectId: proj.R!, pct: 60 }],
      units: [unit.fin!],
      fromDay: day(-25),
      tools: ['claude-code'],
    })
    expect(split.wouldCount).toEqual([{ projectId: proj.R, usd: 6 }, { projectId: proj.P, usd: 4 }])
    expect(split.needsAcceptance).toEqual([proj.P])
    const later = await draft(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-2) })
    expect(later.wouldCount).toEqual([{ projectId: proj.R, usd: 0 }])
    expect(await t.client`SELECT 1 FROM usage_assignment WHERE status <> 'deleted' AND status <> 'declined'`).toHaveLength(0)
    expect((await audits('usage-assignment-previewed')).length).toBe(before + 4)
  })

  it("says what this month's part does to the budget of a project the caller runs, and of no other", async () => {
    interface WithBudget extends Preview {
      budget: Array<{ projectId: string; budgetUsd: number; spentUsd: number; afterUsd: number }>
    }
    const ask = (session: Session, body: Body & { assignmentId?: string }) =>
      call<WithBudget>(previewPost, { method: 'POST', session, body })
    const [audit] = await t.client<{ id: string }[]>`
      INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
    for (const p of [proj.R!, proj.P!]) {
      await t.client`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
        VALUES ('project', ${p}::uuid, 100, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${audit!.id}::uuid)`
    }
    await rollup(who.f1!, day(0), 8, 'none', null, 'claude-office')
    const older = day(-20).slice(0, 7) === day(0).slice(0, 7) ? 16 : 0
    const body = { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-25) }
    try {
      expect((await ask(mgr(), body)).budget).toEqual([{ projectId: proj.R, budgetUsd: 100, spentUsd: 0, afterUsd: 8 + older }])
      const split = await ask(mgr(), { ...body, shares: [{ projectId: proj.R!, pct: 75 }, { projectId: proj.P!, pct: 25 }] })
      expect(split.budget).toEqual([{ projectId: proj.R, budgetUsd: 100, spentUsd: 0, afterUsd: (8 + older) * 0.75 }])
      expect((await ask(mgr(), { ...body, shares: [{ projectId: proj.P!, pct: 100 }] })).budget).toEqual([])
      expect((await ask(dev(), body)).budget).toEqual([])

      const a = await create(mgr(), body)
      await rollup(who.f4!, day(0), 5, 'assigned', proj.R, 'claude-chrome', a.id)
      try {
        const edit = await ask(mgr(), { ...body, assignmentId: a.id })
        expect(edit.budget).toEqual([{ projectId: proj.R, budgetUsd: 100, spentUsd: 5, afterUsd: 13 + older }])
      } finally {
        await t.client`DELETE FROM usage_rollup_daily WHERE assignment_id = ${a.id}::uuid`
        await remove(mgr(), a.id)
      }
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE day = ${day(0)}::date AND tool IN ('claude-office', 'claude-chrome')`
      await t.client`DELETE FROM allocation WHERE audit_event_id = ${audit!.id}::uuid`
    }
  })

  it('days an assignment placed on a project that has since ended are frozen, in its own edit too', async () => {
    const body = { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f4!], fromDay: day(-25), tools: ['claude-office'] }
    const a = await create(mgr(), body)
    await rollup(who.f4!, day(-15), 7, 'assigned', proj.OLD, 'claude-office', a.id)
    try {
      const p = await draft(mgr(), { ...body, assignmentId: a.id })
      expect(p).toMatchObject({ amountsShown: true, frozen: 7, wouldCount: [{ projectId: proj.R, usd: 0 }], staysAssigned: 0 })
    } finally {
      await t.client`DELETE FROM usage_rollup_daily WHERE assignment_id = ${a.id}::uuid`
      await remove(mgr(), a.id)
    }
  })

  it('never shows amounts for people outside the caller\'s authority, whatever the size', async () => {
    const p = await draft(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], people: [who.o1!], fromDay: day(-25) })
    expect(p).toMatchObject({ amountsShown: false, wouldCount: null, staysTagged: null, staysDefault: null, staysAssigned: null, frozen: null, outsideAuthority: 1 })
    const none = await draft(dev(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], fromDay: day(-25) })
    expect(none).toMatchObject({ amountsShown: false, wouldCount: null, outsideAuthority: 1 })
  })

  it('a small group shows no amounts to a project manager without the people-scope grant', async () => {
    const small = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f1!, who.f4!], fromDay: day(-25), toDay: day(25) })
    const forPm = await call<Preview>(storedPreviewPost, { method: 'POST', session: pm(), params: { id: small.id } })
    expect(forPm).toMatchObject({ coveredCount: 2, amountsShown: false, wouldCount: null, needsAcceptance: [proj.P] })
    const forMgr = await call<Preview>(storedPreviewPost, { method: 'POST', session: mgr(), params: { id: small.id } })
    expect(forMgr).toMatchObject({ amountsShown: true, wouldCount: [{ projectId: proj.P, usd: 16 }] })
    expect(await status(storedPreviewPost, { method: 'POST', session: dev(), params: { id: small.id } })).toBe(404)
    await remove(mgr(), small.id)

    const large = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], units: [unit.fin!], fromDay: day(-25), toDay: day(25) })
    const big = await call<Preview>(storedPreviewPost, { method: 'POST', session: pm(), params: { id: large.id } })
    expect(big).toMatchObject({ coveredCount: 6, amountsShown: true, wouldCount: [{ projectId: proj.P, usd: 16 }], staysTagged: 4, staysDefault: 3 })
    await remove(mgr(), large.id)
  })
})

describe("the project's lines", () => {
  it('one line per assignment, with counts and no names; members and whoever runs it only', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], units: [unit.fin!], people: [who.f2!], fromDay: day(-10), toDay: day(10), tools: ['claude-office'] })
    interface Lines {
      lines: Array<Record<string, unknown>>
      canAssign: boolean
      runsProject: boolean
      projectEnded: boolean
    }
    const forMember = await call<Lines>(projectLinesGet, { method: 'GET', session: dev(), params: { id: proj.R! } })
    expect(forMember).toMatchObject({ canAssign: false, runsProject: false, projectEnded: false, more: false })
    expect(await call<Lines>(projectLinesGet, { method: 'GET', session: platform(), params: { id: proj.OLD! } })).toMatchObject({
      lines: [],
      runsProject: true,
      projectEnded: true,
    })
    expect(forMember.lines).toEqual([
      { id: a.id, status: 'active', changeOf: null, pct: 100, units: ['Unit fin'], namedCount: 1, coveredCount: 6, fromDay: day(-10), toDay: day(10), tools: ['claude-office'] },
    ])
    const forMgr = await call<Lines>(projectLinesGet, { method: 'GET', session: mgr(), params: { id: proj.R! } })
    expect(forMgr).toMatchObject({ canAssign: true, runsProject: true })
    expect((await call<Lines>(projectLinesGet, { method: 'GET', session: owner(), params: { id: proj.R! } })).canAssign).toBe(true)
    expect(await status(projectLinesGet, { method: 'GET', session: pm(), params: { id: proj.R! } })).toBe(403)
    expect(await status(projectLinesGet, { method: 'GET', session: adminB(), params: { id: proj.R! } })).toBe(403)
    expect(await status(projectLinesGet, { method: 'GET', session: platform(), params: { id: MISSING } })).toBe(404)
    expect(await t.client`SELECT 1 FROM project_assignment WHERE project_id = ${proj.R}::uuid AND teammate_id = ${who.f2}::uuid`).toHaveLength(0)
    await remove(mgr(), a.id)
  })
})

describe('the list', () => {
  it('each viewer sees what is within their authority, and what they made', async () => {
    const fin = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f2!], fromDay: day(-10), tools: ['claude-office'] })
    const ops = await create(adminA(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.o1!], fromDay: day(-10), tools: ['claude-office'] })
    const ids = async (s: Session, query: Record<string, string> = {}) =>
      (await call<{ assignments: Array<{ id: string }> }>(listGet, { method: 'GET', session: s, query })).assignments.map((x) => x.id).sort()
    const both = [fin.id, ops.id].sort()
    expect(await ids(platform())).toEqual(both)
    expect(await ids(adminA())).toEqual(both)
    expect(await ids(mgr())).toEqual([fin.id])
    expect(await ids(owner())).toEqual([fin.id])
    expect(await ids(pm())).toEqual([ops.id])
    expect(await ids(dev())).toEqual([])
    expect(await ids(adminB())).toEqual([])
    expect(await ids(adminA(), { view: 'mine' })).toEqual([ops.id])
    expect(await ids(platform(), { projectId: proj.P! })).toEqual([ops.id])
    const declined = (await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM usage_assignment WHERE status = 'declined' AND replaces_id IS NULL`).map((r) => r.id).sort()
    expect(declined.length).toBeGreaterThan(0)
    expect(await ids(platform(), { status: 'declined' })).toEqual(declined)
    expect(await status(listGet, { method: 'GET', session: platform(), query: { view: 'everything' } })).toBe(400)
    await remove(mgr(), fin.id)
    await remove(adminA(), ops.id)
  })
})

describe("the editor's options", () => {
  interface Options {
    canAssign: boolean
    orgTree: boolean
    units: Array<{ id: string; name: string; regionCode: string; depth: number; people: number }>
    tools: string[]
    earliestDay: string
    today: string
  }
  const options = (s: Session) => call<Options>(optionsGet, { method: 'GET', session: s })
  const unitIds = async (s: Session) => (await options(s)).units.map((u) => u.id).sort()
  const people = async (s: Session, q: string) =>
    (await call<{ people: Array<{ id: string; signedIn: boolean; unit: string }> }>(peopleGet, { method: 'GET', session: s, query: { q } })).people
  const projects = async (s: Session, query: Record<string, string> = {}) =>
    (await call<{ projects: Array<{ id: string; runs: boolean }> }>(projectsGet, { method: 'GET', session: s, query })).projects

  it('the units are the ones whose people the viewer holds authority over, with who they cover today', async () => {
    const sorted = (...ids: Array<string | undefined>) => ids.map((x) => x!).sort()
    expect(await unitIds(platform())).toEqual(sorted(unit.rootA, unit.fin, unit.ap, unit.big, unit.ops, unit.rootB, unit.svc))
    expect(await unitIds(adminA())).toEqual(sorted(unit.rootA, unit.fin, unit.ap, unit.big, unit.ops))
    expect(await unitIds(adminB())).toEqual(sorted(unit.rootB, unit.svc))
    expect(await unitIds(mgr())).toEqual(sorted(unit.fin, unit.ap, unit.big))
    expect(await unitIds(owner())).toEqual(sorted(unit.fin, unit.ap, unit.big))
    for (const s of [pm(), dev()]) {
      expect(await options(s)).toMatchObject({ canAssign: false, units: [] })
    }
    const o = await options(mgr())
    expect(o).toMatchObject({ canAssign: true, orgTree: true, unitsMore: false, today: day(0) })
    expect(o.units.find((u) => u.id === unit.fin)).toMatchObject({ name: 'Unit fin', regionCode: 'as-a', depth: 2, people: 6 })
    expect(o.units.find((u) => u.id === unit.ap)).toMatchObject({ depth: 3, people: 1 })
    expect(o.tools).toEqual(expect.arrayContaining(['claude-code', 'claude-office']))
    expect(o.earliestDay < day(0)).toBe(true)
  })

  it('the people are found whether or not they signed in, and only inside the viewer\'s authority', async () => {
    expect(await people(mgr(), 'f2@as')).toEqual([{ id: who.f2, name: 'f2', email: 'f2@as.test', unit: 'Unit fin', signedIn: false }])
    expect((await people(mgr(), 'a1@as')).map((p) => p.id)).toEqual([who.a1])
    expect(await people(mgr(), 'o1@as')).toEqual([])
    expect(await people(owner(), 'o1@as')).toEqual([])
    expect((await people(owner(), 'f2@as')).map((p) => p.id)).toEqual([who.f2])
    expect((await people(adminA(), 'o1@as')).map((p) => p.id)).toEqual([who.o1])
    expect(await people(adminA(), 'b1@as')).toEqual([])
    expect((await people(platform(), 'b1@as')).map((p) => p.id)).toEqual([who.b1])
    for (const s of [pm(), dev()]) expect(await people(s, 'f1@as')).toEqual([])
    await t.client`UPDATE teammate SET provisional = true WHERE id = ${who.f3}::uuid`
    try {
      expect(await people(mgr(), 'f3@as')).toEqual([])
    } finally {
      await t.client`UPDATE teammate SET provisional = false WHERE id = ${who.f3}::uuid`
    }
    expect(await status(peopleGet, { method: 'GET', session: mgr(), query: { q: 'f' } })).toBe(400)
  })

  it('the projects are the live ones, and each says whether the viewer runs it', async () => {
    expect((await projects(mgr())).map((p) => p.id)).toEqual([proj.R])
    expect((await projects(pm())).map((p) => p.id)).toEqual([proj.P])
    expect((await projects(owner())).map((p) => p.id)).toEqual([proj.R])
    expect(await projects(dev())).toEqual([])
    const found = await projects(mgr(), { q: 'Project' })
    expect(found.map((p) => [p.id, p.runs])).toEqual([[proj.R, true], [proj.P, false], [proj.Q, false]])
    expect((await projects(mgr(), { q: 'OLD' })).map((p) => p.id)).toEqual([])
    expect((await projects(adminB(), { q: 'Project' })).filter((p) => p.runs).map((p) => p.id)).toEqual([proj.Q])
    expect((await projects(platform(), { q: 'Project' })).every((p) => p.runs)).toBe(true)
    expect((await projects(mgr(), { id: proj.P! })).map((p) => [p.id, p.runs])).toEqual([[proj.P, false]])
    expect((await projects(mgr(), { id: proj.R! })).map((p) => [p.id, p.runs])).toEqual([[proj.R, true]])
    expect(await projects(mgr(), { id: proj.OLD! })).toEqual([])
    expect(await projects(mgr(), { id: MISSING })).toEqual([])
    expect(await status(projectsGet, { method: 'GET', session: mgr(), query: { id: 'not-an-id' } })).toBe(400)
  })
})

