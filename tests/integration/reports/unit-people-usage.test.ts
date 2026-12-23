// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import cardsGet from '../../../server/api/v1/reports/cost-centres/index.get'
import drillGet from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import { fetchUnitPeopleUsage } from '../../../server/reporting/unit-people'
import { resetReportCache } from '../../../server/reporting/report-cache'
import { taggedByPeopleShare, type UnitPeopleUsage } from '../../../shared/reports/unit-people'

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
const D0 = day(-20)
const D1 = day(-19)
const D2 = day(-18)
const WINDOW = { startIso: `${D0}T00:00:00.000Z`, endIso: `${day(-17)}T00:00:00.000Z` }
const RANGE = { from: D0, to: D2 }

async function addUnit(
  key: string,
  k: 'a' | 'b',
  code: string,
  path: string,
  parent: string | null,
  o: { type?: string; costOwning?: boolean; retired?: boolean } = {},
): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit, retired_at)
    VALUES (${region[k]}::uuid, ${parent}::uuid, ${path}::ltree, ${code}, ${'Unit ' + key}, ${o.type ?? 'bu'},
            ${o.costOwning ?? true}, ${o.retired ? new Date().toISOString() : null}::timestamptz)
    RETURNING id::text AS id`
  unit[key] = r!.id
}

async function addPerson(key: string, k: 'a' | 'b', unitKey: string, role = 'developer', signedIn = true): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
    VALUES (${'oid-' + key}, ${key + '@up.test'}, ${'Person ' + key}, ${role}, ${region[k]}::uuid, ${unit[unitKey]}::uuid, true,
            ${signedIn ? new Date().toISOString() : null}::timestamptz)
    RETURNING id::text AS id`
  who[key] = r!.id
}

async function rollup(key: string, d: string, usd: number, basis: string, project: string | null = null): Promise<void> {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance,
                                    basis, cost_usd, tokens, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, ${project}::uuid, 'claude-code', 'provider-usage',
           ${basis}, ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${who[key]}::uuid`
}

const sess = (key: string, role: string, k: 'a' | 'b', orgPath: string): Session =>
  ({ teammateId: who[key], email: `${key}@up.test`, displayName: key, role, regionId: region[k], orgPath, issuedAt: new Date().toISOString() }) as Session
const platform = () => sess('platform', 'platform-admin', 'a', 'default')
const adminA = () => sess('adminA', 'admin', 'a', 'default')
const adminB = () => sess('adminB', 'admin', 'b', 'default')
const owner = () => sess('owner', 'developer', 'a', 'default.ops.team')
const mgr = () => sess('mgr', 'manager', 'a', 'default.fin')
const dev = () => sess('t1', 'developer', 'a', 'default.fin')

async function call<T>(h: Handler, o: Parameters<typeof routeEvent>[0]): Promise<T> {
  return (await h(routeEvent(o))) as T
}
interface Cards {
  cards: Array<{ id: string; code: string; peopleUsage?: UnitPeopleUsage }>
}
interface Drill {
  cc: { id: string }
  peopleUsage?: UnitPeopleUsage
}
const list = (session: Session) => call<Cards>(cardsGet, { method: 'GET', session, query: RANGE })
const drill = (session: Session, unitKey: string) =>
  call<Drill>(drillGet, { method: 'GET', session, params: { ccId: unit[unitKey]! }, query: RANGE })
const read = async (session: Session, ...unitKeys: string[]) => {
  const got = await fetchUnitPeopleUsage(t.db, session, unitKeys.map((k) => unit[k]!), WINDOW)
  return (key: string) => got.get(unit[key]!)!
}

function expectFigure(got: UnitPeopleUsage, want: UnitPeopleUsage, label = ''): void {
  for (const k of ['totalUsd', 'ownTagUsd', 'ownDefaultUsd', 'assignedUsd', 'notBrokenDownUsd'] as const) {
    expect(got[k], `${label} ${k}`).toBeCloseTo(want[k], 6)
  }
  expect(
    { with: got.peopleWithUsage, signedIn: got.peopleSignedIn, noAmount: got.peopleNoAmount, canAssign: got.canAssign },
    label,
  ).toEqual({ with: want.peopleWithUsage, signedIn: want.peopleSignedIn, noAmount: want.peopleNoAmount, canAssign: want.canAssign })
}
const FIN = (canAssign: boolean): UnitPeopleUsage => ({
  totalUsd: 115,
  ownTagUsd: 54,
  ownDefaultUsd: 6,
  assignedUsd: 30,
  notBrokenDownUsd: 25,
  peopleWithUsage: 4,
  peopleSignedIn: 2,
  peopleNoAmount: 1,
  canAssign,
})
const OPS = (canAssign: boolean): UnitPeopleUsage => ({
  totalUsd: 20,
  ownTagUsd: 8,
  ownDefaultUsd: 0,
  assignedUsd: 0,
  notBrokenDownUsd: 12,
  peopleWithUsage: 2,
  peopleSignedIn: 1,
  peopleNoAmount: 0,
  canAssign,
})
const FIN_B = (canAssign: boolean): UnitPeopleUsage => ({
  totalUsd: 99,
  ownTagUsd: 99,
  ownDefaultUsd: 0,
  assignedUsd: 0,
  notBrokenDownUsd: 0,
  peopleWithUsage: 1,
  peopleSignedIn: 1,
  peopleNoAmount: 0,
  canAssign,
})

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  resetReportCache()
  for (const k of ['a', 'b'] as const) {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES (${'up-' + k}, ${'UP ' + k}) RETURNING id::text AS id`
    region[k] = r!.id
  }
  await addUnit('rootA', 'a', 'default', 'default', null, { type: 'region', costOwning: false })
  await addUnit('fin', 'a', 'fin', 'default.fin', unit.rootA!)
  await addUnit('ap', 'a', 'ap', 'default.fin.ap', unit.fin!, { type: 'team', costOwning: false })
  await addUnit('ops', 'a', 'ops', 'default.ops', unit.rootA!)
  await addUnit('opsTeam', 'a', 'ops-team', 'default.ops.team', unit.ops!, { type: 'team', costOwning: false })
  await addUnit('hold', 'a', 'hold', 'default.hold', unit.rootA!, { type: 'holding', costOwning: false })
  await addUnit('old', 'a', 'old', 'default.old', unit.rootA!, { costOwning: false, retired: true })
  await addUnit('rootB', 'b', 'default', 'default', null, { type: 'region', costOwning: false })
  await addUnit('finB', 'b', 'fin', 'default.fin', unit.rootB!)

  await addPerson('platform', 'a', 'rootA', 'platform-admin')
  await addPerson('adminA', 'a', 'rootA', 'admin')
  await addPerson('adminB', 'b', 'rootB', 'admin')
  await addPerson('owner', 'a', 'opsTeam')
  await addPerson('mgr', 'a', 'fin', 'manager')
  await addPerson('t1', 'a', 'fin')
  await addPerson('t2', 'a', 'fin', 'developer', false)
  await addPerson('t3', 'a', 'ap')
  await addPerson('t4', 'a', 'fin', 'developer', false)
  await addPerson('o1', 'a', 'ops')
  await addPerson('o2', 'a', 'ops', 'developer', false)
  await addPerson('idle', 'a', 'ops')
  await addPerson('b1', 'b', 'finB')
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.fin}::uuid, ${who.owner}::uuid)`

  for (const [code, owningUnit] of [['PF', 'fin'], ['PO', 'ops']] as const) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, ${'h-' + code}, ${'Project ' + code}, 'internal', ${region.a}::uuid, ${unit[owningUnit]}::uuid)
      RETURNING id::text AS id`
    proj[code] = p!.id
  }

  await rollup('t1', D0, 40, 'own-tag', proj.PF)
  await rollup('t1', D1, 6, 'own-default', proj.PF)
  await rollup('t1', D2, 4, 'own-tag')
  await rollup('t2', D0, 30, 'assigned', proj.PO)
  await rollup('t2', D1, 20, 'none')
  await rollup('t3', D0, 10, 'before-basis', proj.PF)
  await rollup('t3', D1, 5, 'before-basis')
  await rollup('t4', D0, 0, 'none')
  await rollup('o1', D0, 8, 'own-tag', proj.PO)
  await rollup('o2', D0, 12, 'none')
  await rollup('b1', D0, 99, 'own-tag')
  await rollup('t1', day(-21), 1000, 'own-tag', proj.PF)
  await rollup('t1', day(-17), 1000, 'none')
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('the figure', () => {
  it('is the usage of the people who sit in the unit, in four parts that add back to it', async () => {
    const of = await read(platform(), 'fin', 'ops')
    expectFigure(of('fin'), FIN(true), 'Finance')
    expectFigure(of('ops'), OPS(true), 'Operations')
    for (const key of ['fin', 'ops']) {
      const u = of(key)
      expect(u.ownTagUsd + u.ownDefaultUsd + u.assignedUsd + u.notBrokenDownUsd, key).toBeCloseTo(u.totalUsd, 6)
    }
  })

  it('assigned usage stays in the person\'s own unit, though the project belongs to another', async () => {
    const of = await read(platform(), 'fin', 'ops')
    expect(of('fin').assignedUsd).toBeCloseTo(30, 6)
    expect(of('ops').assignedUsd).toBe(0)
    expect(of('ops').totalUsd).toBeCloseTo(20, 6)
  })

  it('assigned usage is never counted as tagged: assigning what nobody had placed leaves the tagged share alone', async () => {
    const before = (await read(platform(), 'fin'))('fin')
    expect(taggedByPeopleShare(before)).toBeCloseTo(60 / 115, 10)

    await t.client`UPDATE usage_rollup_daily SET basis = 'assigned', project_id = ${proj.PO}::uuid
                    WHERE teammate_id = ${who.t2}::uuid AND day = ${D1}::date`
    try {
      const after = (await read(platform(), 'fin'))('fin')
      expectFigure(after, { ...FIN(true), assignedUsd: 50, notBrokenDownUsd: 5 }, 'Finance, after')
      expect(taggedByPeopleShare(after)).toBe(taggedByPeopleShare(before))
    } finally {
      await t.client`UPDATE usage_rollup_daily SET basis = 'none', project_id = NULL
                      WHERE teammate_id = ${who.t2}::uuid AND day = ${D1}::date`
    }
    expectFigure((await read(platform(), 'fin'))('fin'), FIN(true), 'Finance, restored')
  })

  it('a team that is not a Business Unit rolls up to the one above it', async () => {
    const of = await read(platform(), 'fin', 'ap')
    expect(of('fin').peopleWithUsage).toBe(4)
    expect(of('ap')).toMatchObject({ totalUsd: 0, peopleWithUsage: 0, peopleSignedIn: 0 })
  })

  it('a person who moved unit is counted under the unit they sit in now, with all their usage', async () => {
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${who.t2}::uuid`
    try {
      const [stamped] = await t.client<{ n: number }[]>`
        SELECT count(*)::int AS n FROM usage_rollup_daily
         WHERE teammate_id = ${who.t2}::uuid AND org_unit_id = ${unit.fin}::uuid`
      expect(stamped!.n).toBe(2)

      const of = await read(platform(), 'fin', 'ops')
      expectFigure(
        of('fin'),
        { ...FIN(true), totalUsd: 65, assignedUsd: 0, notBrokenDownUsd: 5, peopleWithUsage: 3 },
        'Finance without t2',
      )
      expectFigure(
        of('ops'),
        { ...OPS(true), totalUsd: 70, assignedUsd: 30, notBrokenDownUsd: 32, peopleWithUsage: 3 },
        'Operations with t2',
      )
    } finally {
      await t.client`UPDATE teammate SET org_unit_id = ${unit.fin}::uuid WHERE id = ${who.t2}::uuid`
    }
    const of = await read(platform(), 'fin', 'ops')
    expectFigure(of('fin'), FIN(true), 'Finance, restored')
    expectFigure(of('ops'), OPS(true), 'Operations, restored')
  })

  it('counts people with usage, those of them who signed in, and those with no dollar amount', async () => {
    const of = await read(platform(), 'fin', 'ops')
    expect(of('fin')).toMatchObject({ peopleWithUsage: 4, peopleSignedIn: 2, peopleNoAmount: 1 })
    expect(of('ops')).toMatchObject({ peopleWithUsage: 2, peopleSignedIn: 1, peopleNoAmount: 0 })
  })

  it('a unit nobody in has usage is a zero figure, not a missing one', async () => {
    const of = await read(platform(), 'hold', 'old')
    for (const key of ['hold', 'old']) {
      expect(of(key), key).toMatchObject({
        totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0, notBrokenDownUsd: 0, peopleWithUsage: 0, peopleSignedIn: 0, peopleNoAmount: 0,
      })
    }
  })
})

describe('a second region', () => {
  it('is not read: the unit with the same path and code keeps its own people', async () => {
    const a = await read(platform(), 'fin')
    expectFigure(a('fin'), FIN(true), 'Finance, region A')
    const b = await read(platform(), 'finB')
    expectFigure(b('finB'), FIN_B(true), 'Finance, region B')
    const both = await read(platform(), 'fin', 'finB')
    expectFigure(both('fin'), FIN(true), 'Finance, region A, read with B')
    expectFigure(both('finB'), FIN_B(true), 'Finance, region B, read with A')
  })

  it('a region admin\'s list carries every region\'s units, and only their own region\'s may be assigned', async () => {
    const all = [unit.fin!, unit.ops!, unit.finB!].sort()
    const a = await list(adminA())
    expect(a.cards.map((c) => c.id).sort()).toEqual(all)
    expectFigure(a.cards.find((c) => c.id === unit.fin)!.peopleUsage!, FIN(true), 'admin A, Finance')
    expectFigure(a.cards.find((c) => c.id === unit.ops)!.peopleUsage!, OPS(true), 'admin A, Operations')
    expectFigure(a.cards.find((c) => c.id === unit.finB)!.peopleUsage!, FIN_B(false), 'admin A, Finance in region B')

    const b = await list(adminB())
    expect(b.cards.map((c) => c.id).sort()).toEqual(all)
    expectFigure(b.cards.find((c) => c.id === unit.finB)!.peopleUsage!, FIN_B(true), 'admin B, Finance')
    expectFigure(b.cards.find((c) => c.id === unit.fin)!.peopleUsage!, FIN(false), 'admin B, Finance in region A')
  })

  it('a region admin holds no authority over another region\'s unit', async () => {
    expect((await read(adminA(), 'finB'))('finB').canAssign).toBe(false)
    expect((await read(adminB(), 'fin'))('fin').canAssign).toBe(false)
    expect((await read(adminB(), 'finB'))('finB').canAssign).toBe(true)
  })
})

describe('"may assign"', () => {
  it('a platform admin and the region\'s admin: every live Business Unit', async () => {
    for (const caller of [platform(), adminA()]) {
      const of = await read(caller, 'fin', 'ops')
      expect([of('fin').canAssign, of('ops').canAssign], caller.role).toEqual([true, true])
    }
  })

  it('a Business Unit owner: the unit they own, not the one they sit under', async () => {
    const of = await read(owner(), 'fin', 'ops')
    expect(of('fin').canAssign).toBe(true)
    expect(of('ops').canAssign).toBe(false)
    expectFigure(of('fin'), FIN(true), 'owner, Finance')
    expectFigure(of('ops'), OPS(false), 'owner, Operations')
  })

  it('someone who sits in the unit and owns nothing: no', async () => {
    const of = await read(dev(), 'fin', 'ops')
    expect([of('fin').canAssign, of('ops').canAssign]).toEqual([false, false])
  })

  it('never for a holding unit or a retired one, whoever asks', async () => {
    const of = await read(platform(), 'hold', 'old')
    expect([of('hold').canAssign, of('old').canAssign]).toEqual([false, false])
  })

  it('the routes carry it per viewer: the owner and the manager see Finance and may assign its people', async () => {
    for (const session of [owner(), mgr()]) {
      const cards = (await list(session)).cards
      expect(cards.map((c) => c.id), session.role).toEqual([unit.fin!])
      expectFigure(cards[0]!.peopleUsage!, FIN(true), `${session.role}, list`)
      expectFigure((await drill(session, 'fin')).peopleUsage!, FIN(true), `${session.role}, the unit's own page`)
    }
  })
})

describe('the AI budget preview', () => {
  it('on: the list and the unit\'s own page send the same figure', async () => {
    const card = (await list(adminA())).cards.find((c) => c.id === unit.fin)!
    const page = await drill(adminA(), 'fin')
    expect(page.peopleUsage).toEqual(card.peopleUsage)
  })

  it('off: neither sends it at all', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    resetReportCache()
    try {
      const cards = (await list(adminA())).cards
      expect(cards.length).toBe(3)
      for (const c of cards) expect(c, c.code).not.toHaveProperty('peopleUsage')
      expect(await drill(adminA(), 'fin')).not.toHaveProperty('peopleUsage')
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
      resetReportCache()
    }
    expect((await list(adminA())).cards.every((c) => c.peopleUsage !== undefined)).toBe(true)
  })
})
