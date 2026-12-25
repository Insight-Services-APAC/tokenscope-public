// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import { runUsageAssignments } from '../../../server/workers/usage-assignments'
import { assignmentRecipients } from '../../../server/assignments/authority'
import createPost from '../../../server/api/v1/assignments/index.post'
import oneGet from '../../../server/api/v1/assignments/[id]/index.get'
import onePut from '../../../server/api/v1/assignments/[id]/index.put'
import decisionPost from '../../../server/api/v1/assignments/[id]/decision.post'
import endPost from '../../../server/api/v1/assignments/[id]/end.post'
import confirmPost from '../../../server/api/v1/assignments/[id]/confirm.post'
import oneDelete from '../../../server/api/v1/assignments/[id]/index.delete'
import { computeOwnsCostCentre } from '../../../server/auth/report-scope'
import { requireProjectMembership } from '../../../server/usage/consumption'
import previewPut from '../../../server/api/v1/admin/settings/preview-features.put'

type Handler = (e: H3Event) => unknown

let t: TestDb
const region: Record<'a' | 'b', string> = { a: '', b: '' }
const unit: Record<string, string> = {}
const who: Record<string, string> = {}
const proj: Record<string, string> = {}
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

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
    VALUES (${'oid-' + key}, ${key + '@tm.test'}, ${key}, ${role}, ${region[k]}::uuid, ${unitId}::uuid, true,
            ${signedIn ? new Date().toISOString() : null}::timestamptz)
    RETURNING id::text AS id`
  who[key] = r!.id
}

async function addProject(code: string, k: 'a' | 'b', cou: string): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES (${code}, ${'h-' + code}, ${'Project ' + code}, 'internal', ${region[k]}::uuid, ${cou}::uuid)
    RETURNING id::text AS id`
  proj[code] = r!.id
}

const sess = (key: string, role: string, k: 'a' | 'b', orgPath: string): Session =>
  ({ teammateId: who[key], email: `${key}@tm.test`, displayName: key, role, regionId: region[k], orgPath, issuedAt: new Date().toISOString() }) as Session
const platform = () => sess('platform', 'platform-admin', 'a', 'default')
const mgr = () => sess('mgr', 'manager', 'a', 'default.fin')
const mgr2 = () => sess('mgr2', 'manager', 'a', 'default.fin')
const mgrOps = () => sess('mgrOps', 'manager', 'a', 'default.ops')
const owner = () => sess('owner', 'developer', 'a', 'default.ops')
const pm = () => sess('pm', 'developer', 'a', 'default.ops')

async function call<T>(h: Handler, o: Parameters<typeof routeEvent>[0]): Promise<T> {
  return (await h(routeEvent(o))) as T
}
async function status(h: Handler, o: Parameters<typeof routeEvent>[0]): Promise<number> {
  try {
    await h(routeEvent(o))
  } catch (e) {
    return (e as { statusCode: number }).statusCode
  }
  throw new Error('expected the route to refuse')
}

interface Body {
  shares: Array<{ projectId: string; pct: number }>
  people?: string[]
  units?: string[]
  fromDay: string
  toDay?: string | null
}
const create = (session: Session, body: Body) => call<{ id: string; status: string }>(createPost, { method: 'POST', session, body })
interface One {
  id: string
  status: string
  version: number
  changeId: string | null
  toDay: string | null
  people: Array<{ id: string }>
  can: Record<string, boolean>
}
const one = (session: Session, id: string) => call<One>(oneGet, { method: 'GET', session, params: { id } })

const row = async (id: string) =>
  (
    await t.client<{ status: string; lapse_at: string | null; version: number; end_notice_day: string | null }[]>`
      SELECT status, lapse_at::text AS lapse_at, version, end_notice_day::text AS end_notice_day
        FROM usage_assignment WHERE id = ${id}::uuid`
  )[0]

async function lines(kind: string, person: string, assignmentId: string): Promise<string[]> {
  const rows = await t.client<{ line: string }[]>`
    SELECT l->'facts'->>'line' AS line
      FROM inbox_item i, jsonb_array_elements(i.body->'lines') l
     WHERE i.category = ${kind} AND i.recipient_teammate_id = ${who[person]!}::uuid
       AND i.ack_state IN ('unread', 'read', 'acknowledged')
       AND l->'facts'->>'href' = ${'/assignments?id=' + assignmentId}
     ORDER BY 1`
  return [...rows].map((r) => r.line)
}

const openConditions = async (kind: string, assignmentId: string) =>
  [
    ...(await t.client<{ subject_key: string }[]>`
      SELECT subject_key FROM alert_condition
       WHERE kind = ${kind} AND cleared_at IS NULL AND starts_with(subject_key, ${'assignment:' + assignmentId})
       ORDER BY 1`),
  ].map((r) => r.subject_key)

const run = (now?: Date) => runUsageAssignments(t.db, now ? { now } : undefined)
const overdue = (id: string) => t.client`UPDATE usage_assignment SET lapse_at = now() - interval '1 minute' WHERE id = ${id}::uuid`
const confirmIsDue = (id: string) => t.client`UPDATE usage_assignment SET confirm_due = ${day(-1)}::date WHERE id = ${id}::uuid`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  for (const k of ['a', 'b'] as const) {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES (${'tm-' + k}, ${'TM ' + k}) RETURNING id::text AS id`
    region[k] = r!.id
  }
  unit.rootA = await addUnit('a', 'default', 'default', null, 'region')
  unit.fin = await addUnit('a', 'fin', 'default.fin', unit.rootA)
  unit.ops = await addUnit('a', 'ops', 'default.ops', unit.rootA)
  unit.rootB = await addUnit('b', 'default', 'default', null, 'region')

  await addPerson('platform', 'a', unit.rootA!, 'platform-admin')
  await addPerson('adminA', 'a', unit.rootA!, 'admin')
  await addPerson('adminB', 'b', unit.rootB!, 'admin')
  await addPerson('mgr', 'a', unit.fin!, 'manager')
  await addPerson('mgr2', 'a', unit.fin!, 'manager')
  await addPerson('owner', 'a', unit.ops!)
  await addPerson('mgrOps', 'a', unit.ops!, 'manager')
  await addPerson('pm', 'a', unit.ops!)
  for (let i = 1; i <= 15; i++) await addPerson(`f${i}`, 'a', unit.fin!, 'developer', false)
  await addPerson('o1', 'a', unit.ops!, 'developer', false)
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.fin}::uuid, ${who.owner}::uuid)`

  await addProject('R', 'a', unit.fin!)
  await addProject('E', 'a', unit.fin!)
  await addProject('P', 'a', unit.ops!)
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj.P}::uuid, ${who.pm}::uuid, tstzrange(now() - interval '60 days', NULL), 'manager')`
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('lapse after 30 days with no answer', () => {
  it('a waiting assignment lapses: claims gone, the manager no longer asked, the assigner told, audited', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f1!], fromDay: day(-10), toDay: day(40) })
    expect(a.status).toBe('waiting')
    expect(await openConditions('assignment-waiting', a.id)).toHaveLength(1)
    expect((await t.client`SELECT 1 FROM usage_assignment_claim WHERE assignment_id = ${a.id}::uuid`).length).toBeGreaterThan(0)

    expect((await run()).lapsed).toBe(0)
    expect((await row(a.id))!.status).toBe('waiting')

    await overdue(a.id)
    const out = await run()
    expect(out).toMatchObject({ lapsed: 1 })
    expect(out.skipped).toBeUndefined()
    expect(await row(a.id)).toMatchObject({ status: 'lapsed', lapse_at: null })
    expect(await t.client`SELECT 1 FROM usage_assignment_claim WHERE assignment_id = ${a.id}::uuid`).toHaveLength(0)
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f1}::uuid`).toHaveLength(0)
    expect(await openConditions('assignment-waiting', a.id)).toEqual([])
    expect(await lines('assignment-decided', 'mgr', a.id)).toEqual([expect.stringMatching(/^No answer in 30 days, so it lapsed: Project P, from /)])
    const [audit] = await t.client<{ actor_system: string | null; actor_teammate_id: string | null; payload: Record<string, unknown> }[]>`
      SELECT actor_system, actor_teammate_id::text AS actor_teammate_id, payload FROM audit_event
       WHERE event_type = 'usage-assignment-lapsed' AND subject_id = ${a.id}::uuid`
    expect(audit).toMatchObject({
      actor_system: 'usage-assignments-worker',
      actor_teammate_id: null,
      payload: { before: { status: 'waiting' }, after: { status: 'lapsed' }, context: { changeTo: null, notAnsweredBy: [proj.P] } },
    })

    const v = await one(mgr(), a.id)
    expect(await status(decisionPost, { method: 'POST', session: pm(), params: { id: a.id }, body: { decision: 'accept', version: v.version } })).toBe(409)
    expect((await run()).lapsed).toBe(0)
    const again = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f1!], fromDay: day(-10), toDay: day(40) })
    expect(again.status).toBe('waiting')
  })

  it('a waiting change lapses alone: the accepted assignment stays in force, as it was', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f2!], fromDay: day(-10), toDay: day(40) })
    expect(a.status).toBe('active')
    const before = await one(mgr(), a.id)
    const put = await call<{ changeId: string | null }>(onePut, {
      method: 'PUT',
      session: mgr(),
      params: { id: a.id },
      body: {
        shares: [
          { projectId: proj.R!, pct: 50 },
          { projectId: proj.P!, pct: 50 },
        ],
        people: [who.f2!],
        fromDay: day(-10),
        toDay: day(40),
        version: before.version,
      },
    })
    const changeId = put.changeId!
    expect((await row(changeId))!.status).toBe('waiting')
    const proposed = (await row(a.id))!.version

    await overdue(changeId)
    expect((await run()).lapsed).toBe(1)
    expect((await row(changeId))!.status).toBe('lapsed')
    const after = await one(mgr(), a.id)
    expect(after).toMatchObject({ status: 'active', changeId: null, toDay: day(40) })
    expect(after.version).toBe(proposed + 1)
    expect([
      ...(await t.client`SELECT project_id::text AS p, pct FROM usage_assignment_share WHERE assignment_id = ${a.id}::uuid`),
    ]).toEqual([expect.objectContaining({ p: proj.R, pct: 100 })])
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f2}::uuid`).not.toHaveLength(0)
    expect(await openConditions('assignment-waiting', changeId)).toEqual([])
    expect(await lines('assignment-decided', 'mgr', a.id)).toEqual([
      expect.stringMatching(/^No answer in 30 days, so it lapsed: change to Project [PR], Project [PR], from /),
    ])
  })

  it('one that was accepted meanwhile is not lapsed, whatever its clock said', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f3!], fromDay: day(-10), toDay: day(40) })
    const v = await one(pm(), a.id)
    await call(decisionPost, { method: 'POST', session: pm(), params: { id: a.id }, body: { decision: 'accept', version: v.version } })
    await overdue(a.id)
    expect((await run()).lapsed).toBe(0)
    expect((await row(a.id))!.status).toBe('active')
  })
})

describe('the 90-day question for an open assignment', () => {
  it('asks the assigner once it is due, once; confirming answers it', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f4!], fromDay: day(-10) })
    expect((await run()).confirmDue).toBe(0)
    expect(await openConditions('assignment-confirm', a.id)).toEqual([])

    await confirmIsDue(a.id)
    expect(await run()).toMatchObject({ confirmDue: 1, confirmCleared: 0 })
    expect(await run()).toMatchObject({ confirmDue: 1, confirmCleared: 0 })
    expect(await openConditions('assignment-confirm', a.id)).toEqual([`assignment:${a.id}`])
    expect(await lines('assignment-confirm', 'mgr', a.id)).toEqual([expect.stringMatching(/^Still needed\? Project R, from .*, no end date$/)])
    expect(await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who.f4}::uuid`).not.toHaveLength(0)
    expect((await one(mgr(), a.id)).can.confirm).toBe(true)
    expect(await status(confirmPost, { method: 'POST', session: pm(), params: { id: a.id } })).toBe(403)

    await call(confirmPost, { method: 'POST', session: mgr(), params: { id: a.id } })
    expect(await openConditions('assignment-confirm', a.id)).toEqual([])
    expect(await lines('assignment-confirm', 'mgr', a.id)).toEqual([])
    expect(await run()).toMatchObject({ confirmDue: 0, confirmCleared: 0 })
  })

  it('a question that is no longer due is closed by the next run', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f5!], fromDay: day(-10) })
    await confirmIsDue(a.id)
    await run()
    expect(await openConditions('assignment-confirm', a.id)).toHaveLength(1)
    await t.client`UPDATE usage_assignment SET confirm_due = ${day(30)}::date WHERE id = ${a.id}::uuid`
    expect(await run()).toMatchObject({ confirmCleared: 1 })
    expect(await openConditions('assignment-confirm', a.id)).toEqual([])
    expect(await lines('assignment-confirm', 'mgr', a.id)).toEqual([])
  })

  it('giving it an end date closes the question at once', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f6!], fromDay: day(-10) })
    await confirmIsDue(a.id)
    await run()
    expect(await openConditions('assignment-confirm', a.id)).toHaveLength(1)
    const v = await one(mgr(), a.id)
    await call(onePut, {
      method: 'PUT',
      session: mgr(),
      params: { id: a.id },
      body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f6!], fromDay: day(-10), toDay: day(60), version: v.version },
    })
    expect(await openConditions('assignment-confirm', a.id)).toEqual([])
  })

  it('an edit that leaves it open answers the question too: the 90 days start again', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f15!], fromDay: day(-10) })
    await confirmIsDue(a.id)
    await run()
    expect(await openConditions('assignment-confirm', a.id)).toHaveLength(1)
    const v = await one(mgr(), a.id)
    await call(onePut, {
      method: 'PUT',
      session: mgr(),
      params: { id: a.id },
      body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f15!], fromDay: day(-5), version: v.version },
    })
    expect(await openConditions('assignment-confirm', a.id)).toEqual([])
    expect(await lines('assignment-confirm', 'mgr', a.id)).toEqual([])
    const [r] = await t.client`SELECT confirm_due::text AS due FROM usage_assignment WHERE id = ${a.id}::uuid`
    expect(r!.due).toBe(day(90))
    expect(await run()).toMatchObject({ confirmDue: 0, confirmCleared: 0 })
  })
})

describe('when the assigner has left', () => {
  let left = ''

  it('the people who hold authority over everyone it names are asked instead, not the admins', async () => {
    const a = await create(mgr2(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f7!], fromDay: day(-10) })
    left = a.id
    expect(await assignmentRecipients(t.db, { id: a.id, created_by: who.mgr2!, status: 'active' })).toEqual({ assignerActs: true, ids: [who.mgr2] })

    await t.client`UPDATE teammate SET is_active = false WHERE id = ${who.mgr2}::uuid`
    const now = await assignmentRecipients(t.db, { id: a.id, created_by: who.mgr2!, status: 'active' })
    expect(now.assignerActs).toBe(false)
    expect([...now.ids].sort()).toEqual([who.mgr!, who.owner!].sort())

    await confirmIsDue(a.id)
    await run()
    expect(await openConditions('assignment-confirm', a.id)).toEqual(
      [`assignment:${a.id}:for:${who.mgr}`, `assignment:${a.id}:for:${who.owner}`].sort(),
    )
    for (const p of ['mgr', 'owner']) expect(await lines('assignment-confirm', p, a.id)).toHaveLength(1)
    for (const p of ['mgr2', 'platform', 'adminA', 'adminB', 'mgrOps']) expect(await lines('assignment-confirm', p, a.id)).toEqual([])
  })

  it('one of them may answer, and the question closes for all of them', async () => {
    expect((await one(owner(), left)).can.confirm).toBe(true)
    expect(await status(confirmPost, { method: 'POST', session: mgrOps(), params: { id: left } })).toBe(403)
    await call(confirmPost, { method: 'POST', session: owner(), params: { id: left } })
    expect(await openConditions('assignment-confirm', left)).toEqual([])
    for (const p of ['mgr', 'owner']) expect(await lines('assignment-confirm', p, left)).toEqual([])
  })

  it('a stand-in may not answer while the assigner is still here', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f8!], fromDay: day(-10) })
    expect((await one(owner(), a.id)).can.confirm).toBe(false)
    expect(await status(confirmPost, { method: 'POST', session: owner(), params: { id: a.id } })).toBe(403)
  })

  it('with nobody nearer, the region\'s admin; with none of those, the platform\'s', async () => {
    const a = await create(mgrOps(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.o1!], fromDay: day(-10) })
    expect(a.status).toBe('active')
    await t.client`UPDATE teammate SET is_active = false WHERE id = ${who.mgrOps}::uuid`
    try {
      expect(await assignmentRecipients(t.db, { id: a.id, created_by: who.mgrOps!, status: 'active' })).toEqual({ assignerActs: false, ids: [who.adminA] })
      await t.client`UPDATE teammate SET is_active = false WHERE id = ${who.adminA}::uuid`
      expect(await assignmentRecipients(t.db, { id: a.id, created_by: who.mgrOps!, status: 'active' })).toEqual({ assignerActs: false, ids: [who.platform] })
      await t.client`UPDATE teammate SET signed_in_at = NULL WHERE id = ${who.platform}::uuid`
      expect(await assignmentRecipients(t.db, { id: a.id, created_by: who.mgrOps!, status: 'active' })).toEqual({ assignerActs: false, ids: [] })
    } finally {
      await t.client`UPDATE teammate SET is_active = true WHERE id IN (${who.adminA}::uuid, ${who.mgrOps}::uuid)`
      await t.client`UPDATE teammate SET signed_in_at = now() WHERE id = ${who.platform}::uuid`
    }
  })
})

describe('the end notice', () => {
  it('is sent once, a week ahead; again when the end moves; not at all further out', async () => {
    const far = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f9!], fromDay: day(-10), toDay: day(20) })
    const near = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f10!], fromDay: day(-10), toDay: day(5) })
    expect((await run()).endNotices).toBe(1)
    expect(await lines('assignment-ending', 'mgr', far.id)).toEqual([])
    expect(await lines('assignment-ending', 'mgr', near.id)).toEqual([`Ends on ${day(5)}: Project R, from ${day(-10)} to ${day(5)}`])
    expect((await row(near.id))!.end_notice_day).toBe(day(5))
    expect((await run()).endNotices).toBe(0)

    const v = await one(mgr(), near.id)
    await call(onePut, {
      method: 'PUT',
      session: mgr(),
      params: { id: near.id },
      body: { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f10!], fromDay: day(-10), toDay: day(3), version: v.version },
    })
    expect((await run()).endNotices).toBe(1)
    expect(await lines('assignment-ending', 'mgr', near.id)).toEqual(
      [`Ends on ${day(3)}: Project R, from ${day(-10)} to ${day(3)}`, `Ends on ${day(5)}: Project R, from ${day(-10)} to ${day(5)}`].sort(),
    )
    expect((await one(mgr(), near.id)).version).toBe(v.version + 1)
  })

  it('names the project when the project\'s end comes first, for an open assignment too', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.E!, pct: 100 }], people: [who.f11!], fromDay: day(-10) })
    expect((await run()).endNotices).toBe(0)
    await t.client`UPDATE project SET end_date = ${day(4) + 'T15:00:00Z'}::timestamptz WHERE id = ${proj.E}::uuid`
    expect((await run()).endNotices).toBe(1)
    expect(await lines('assignment-ending', 'mgr', a.id)).toEqual([
      `Stops counting towards Project E on ${day(4)}, when that project ends: Project E, from ${day(-10)}`,
    ])
    const named = await t.client<{ own: boolean; p: string | null }[]>`
      SELECT starts_with(n.subject_key, ${'assignment:' + a.id + ':'}) AS own, n.facts->>'endingProject' AS p
        FROM alert_notice n
       WHERE n.kind = 'assignment-ending' AND n.gone_at IS NULL`
    expect(named.filter((r) => r.own).map((r) => r.p)).toEqual(['Project E'])
    expect(named.filter((r) => !r.own).every((r) => r.p === null)).toBe(true)
    expect((await run()).endNotices).toBe(0)
  })

  it("names the project's last day, the day before an end at 00:00 UTC", async () => {
    await addProject('M', 'a', unit.fin!)
    await addPerson('f16', 'a', unit.fin!, 'developer', false)
    await t.client`UPDATE project SET end_date = ${day(5) + 'T00:00:00Z'}::timestamptz WHERE id = ${proj.M}::uuid`
    const a = await create(mgr(), { shares: [{ projectId: proj.M!, pct: 100 }], people: [who.f16!], fromDay: day(-10) })
    expect((await run()).endNotices).toBe(1)
    expect(await lines('assignment-ending', 'mgr', a.id)).toEqual([
      `Stops counting towards Project M on ${day(4)}, when that project ends: Project M, from ${day(-10)}`,
    ])
    expect((await row(a.id))!.end_notice_day).toBe(day(4))
  })

  it('is not sent for an end someone just chose', async () => {
    const a = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f12!], fromDay: day(-10), toDay: day(30) })
    await call(endPost, { method: 'POST', session: mgr(), params: { id: a.id }, body: {} })
    expect((await row(a.id))!.end_notice_day).toBe(day(0))
    expect((await run()).endNotices).toBe(0)
    expect(await lines('assignment-ending', 'mgr', a.id)).toEqual([])
  })
})

describe('the ai-budget switch', () => {
  it('off: the worker writes nothing; the off-handler empties the inboxes and leaves a waiting assignment waiting; placed usage comes off its project and goes back on', async () => {
    const waiting = await create(mgr(), { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.f13!], fromDay: day(-10), toDay: day(60) })
    const open = await create(mgr(), { shares: [{ projectId: proj.R!, pct: 100 }], people: [who.f14!], fromDay: day(-10) })
    await confirmIsDue(open.id)
    await run()
    expect(await openConditions('assignment-confirm', open.id)).toHaveLength(1)
    const noticesBefore = await t.client`SELECT 1 FROM alert_notice WHERE kind IN ('assignment-decided', 'assignment-ending') AND gone_at IS NULL`
    expect(noticesBefore.length).toBeGreaterThan(0)
    const placed = async (key: string) =>
      (await t.client`SELECT 1 FROM usage_effective WHERE teammate_id = ${who[key]!}::uuid`).length > 0
    const lastEffect = async () =>
      (
        await t.client<{ e: { assignments: number; defaults: number; people: number; people_changed: number } | null }[]>`
          SELECT payload->'effects'->'ai-budget' AS e FROM audit_event
           WHERE event_type = 'preview-features-updated' ORDER BY ts_recorded DESC LIMIT 1`
      )[0]!.e!
    expect(await placed('f14')).toBe(true)
    const [stored] = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM usage_assignment WHERE status = 'active'`

    const off = await call<{ placements?: { assignments: number; defaults: number; people: number } }>(previewPut, {
      method: 'PUT',
      session: platform(),
      body: { 'ai-budget': false },
    })
    try {
      expect(await placed('f14')).toBe(false)
      expect((await row(open.id))!.status).toBe('active')
      const moved = await lastEffect()
      expect(moved.assignments).toBe(stored!.n)
      expect(moved.people).toBeGreaterThanOrEqual(1)
      expect(moved.people_changed).toBeGreaterThanOrEqual(1)
      expect(off.placements).toEqual({ assignments: moved.assignments, defaults: moved.defaults, people: moved.people })
      expect(await t.client`SELECT 1 FROM alert_condition WHERE kind = 'assignment-confirm' AND cleared_at IS NULL`).toHaveLength(0)
      expect(await t.client`SELECT 1 FROM alert_notice WHERE kind IN ('assignment-decided', 'assignment-ending') AND gone_at IS NULL`).toHaveLength(0)
      expect(
        await t.client`SELECT 1 FROM inbox_item WHERE category IN ('assignment-confirm', 'assignment-decided', 'assignment-ending')
                         AND ack_state IN ('unread', 'read', 'acknowledged')`,
      ).toHaveLength(0)
      expect(await openConditions('assignment-waiting', waiting.id)).toHaveLength(1)

      await overdue(waiting.id)
      expect(await run()).toEqual({ lapsed: 0, confirmDue: 0, confirmCleared: 0, endNotices: 0, skipped: 'switch-off' })
      expect((await row(waiting.id))!.status).toBe('waiting')
    } finally {
      await call(previewPut, { method: 'PUT', session: platform(), body: { 'ai-budget': true } })
    }
    expect(await placed('f14')).toBe(true)
    expect((await lastEffect()).people_changed).toBeGreaterThanOrEqual(1)
    expect(await run()).toMatchObject({ lapsed: 1, confirmDue: 1 })
    expect((await row(waiting.id))!.status).toBe('lapsed')
    expect(await openConditions('assignment-confirm', open.id)).toHaveLength(1)
  })

  it('a save let in before the switch went off does not land after it', async () => {
    const body = { shares: [{ projectId: proj.P!, pct: 100 }], people: [who.o1!], fromDay: day(-40), toDay: day(-20) }
    const before = await t.client`SELECT 1 FROM usage_assignment`
    let answer: Promise<number> = Promise.resolve(0)
    try {
      await t.client.begin(async (tx) => {
        await tx`UPDATE preview_feature_setting SET ai_budget = false, updated_at = now() WHERE key = 'policy'`
        answer = status(createPost, { method: 'POST', session: mgrOps(), body }).catch(() => -1)
        await new Promise((r) => setTimeout(r, 750))
      })
      expect(await answer).toBe(404)
      expect(await t.client`SELECT 1 FROM usage_assignment`).toHaveLength(before.length)
    } finally {
      await answer
      await t.client`UPDATE preview_feature_setting SET ai_budget = true, updated_at = now() WHERE key = 'policy'`
    }
    expect((await create(mgrOps(), body)).status).toBe('active')
  })
})

describe('an assigner or unit owner who has lost the authority', () => {
  let lab = ''
  const own2 = () => sess('own2', 'developer', 'a', 'default.ops')
  const adminA = () => sess('adminA', 'admin', 'a', 'default')
  const ownUnit = () => t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${lab}::uuid, ${who.own2}::uuid)`
  const loseUnit = () => t.client`UPDATE cou_owner SET revoked_at = now() WHERE teammate_id = ${who.own2}::uuid AND revoked_at IS NULL`
  const markUnit = (on: boolean) => t.client`UPDATE org_unit SET is_cost_owning_unit = ${on} WHERE id = ${lab}::uuid`
  const person = async (key: string) => {
    await addPerson(key, 'a', lab, 'developer', false)
    return who[key]!
  }
  const body = (project: string, p: string) => ({ shares: [{ projectId: proj[project]!, pct: 100 }], people: [p], fromDay: day(-10) })
  const decide = async (id: string, decision: 'accept' | 'decline') =>
    ({ method: 'POST' as const, session: pm(), params: { id }, body: { decision, version: (await one(pm(), id)).version } })

  beforeAll(async () => {
    lab = await addUnit('a', 'lab', 'default.lab', unit.rootA!)
    await addPerson('own2', 'a', unit.ops!)
    await addProject('L', 'a', lab)
    await ownUnit()
  })

  it('unmarking the Business Unit stops its owner\'s authority, project and report rights; marking it again gives them back', async () => {
    const p = await person('g1')
    const rights = async () => ({
      reports: await computeOwnsCostCentre(t.db as never, who.own2!),
      project: (await requireProjectMembership(t.db as never, who.own2!, 'L')) !== null,
    })
    await markUnit(false)
    expect(await status(createPost, { method: 'POST', session: own2(), body: body('L', p) })).toBe(403)
    expect(await rights()).toEqual({ reports: false, project: false })
    await markUnit(true)
    expect(await rights()).toEqual({ reports: true, project: true })
    expect((await create(own2(), body('L', p))).status).toBe('active')
  })

  it('a waiting assignment is not accepted once its maker has lost the people or left; declining still works', async () => {
    const a = await create(own2(), body('P', await person('g2')))
    expect(a.status).toBe('waiting')
    await loseUnit()
    expect(await status(decisionPost, await decide(a.id, 'accept'))).toBe(409)
    await ownUnit()
    await t.client`UPDATE teammate SET is_active = false WHERE id = ${who.own2}::uuid`
    expect(await status(decisionPost, await decide(a.id, 'accept'))).toBe(409)
    await t.client`UPDATE teammate SET is_active = true WHERE id = ${who.own2}::uuid`
    expect((await row(a.id))!.status).toBe('waiting')
    await loseUnit()
    await call(decisionPost, await decide(a.id, 'decline'))
    expect((await row(a.id))!.status).toBe('declined')
    await ownUnit()
  })

  it('a waiting change is not accepted either', async () => {
    const a = await create(own2(), body('L', await person('g3')))
    const v = await one(own2(), a.id)
    const changed = await call<{ changeId: string }>(onePut, { method: 'PUT', session: own2(), params: { id: a.id }, body: { ...body('P', who.g3!), version: v.version } })
    await loseUnit()
    expect(await status(decisionPost, await decide(changed.changeId, 'accept'))).toBe(409)
    await ownUnit()
  })

  it('cannot confirm, end or delete what it made, is not offered to, and the question goes to someone who can', async () => {
    const a = await create(own2(), body('L', await person('g4')))
    await loseUnit()
    const v = await one(own2(), a.id)
    expect(v.can).toMatchObject({ edit: false, end: false, delete: false, confirm: false })
    for (const [h, method] of [[confirmPost, 'POST'], [endPost, 'POST'], [oneDelete, 'DELETE']] as const) {
      expect(await status(h, { method, session: own2(), params: { id: a.id }, body: {} })).toBe(403)
    }
    const to = await assignmentRecipients(t.db, { id: a.id, created_by: who.own2!, status: 'active' })
    expect(to).toEqual({ assignerActs: false, ids: [who.adminA] })
    await confirmIsDue(a.id)
    await run()
    expect(await openConditions('assignment-confirm', a.id)).toEqual([`assignment:${a.id}:for:${who.adminA}`])
    expect((await one(adminA(), a.id)).can.confirm).toBe(true)
    await call(confirmPost, { method: 'POST', session: adminA(), params: { id: a.id } })
    await call(oneDelete, { method: 'DELETE', session: adminA(), params: { id: a.id } })
    expect((await row(a.id))!.status).toBe('deleted')
    await ownUnit()
  })

  it('keeps its rights over an assignment in force when one of the people moves to another unit', async () => {
    const [stays, moves] = [await person('g6'), await person('g7')]
    const a = await create(own2(), { ...body('L', stays), people: [stays, moves] })
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops!}::uuid WHERE id = ${moves}::uuid`
    expect((await one(own2(), a.id)).can).toMatchObject({ edit: true, end: true, delete: true })
    expect((await assignmentRecipients(t.db, { id: a.id, created_by: who.own2!, status: 'active' })).assignerActs).toBe(true)
    const edit = async (over: Record<string, unknown>) =>
      ({ method: 'PUT' as const, session: own2(), params: { id: a.id }, body: { ...body('L', stays), people: [stays, moves], ...over, version: (await one(own2(), a.id)).version } })
    await call(onePut, await edit({ note: 'still counting' }))
    expect((await row(a.id))!.status).toBe('active')
    expect(await status(onePut, await edit({ fromDay: day(-12) }))).toBe(403)
    await call(onePut, await edit({ people: [stays] }))
    await call(oneDelete, { method: 'DELETE', session: own2(), params: { id: a.id } })
    expect((await row(a.id))!.status).toBe('deleted')
  })

  it('may still withdraw its own proposal that nobody has accepted', async () => {
    const a = await create(own2(), body('P', await person('g5')))
    await loseUnit()
    expect((await one(own2(), a.id)).can).toMatchObject({ edit: false, end: true, delete: true })
    await call(oneDelete, { method: 'DELETE', session: own2(), params: { id: a.id } })
    expect((await row(a.id))!.status).toBe('deleted')
    await ownUnit()
  })
})
