// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import type { H3Event } from 'h3'
import { resolveServerClock } from '../../../shared/reports/clock'
import endingGet from '../../../server/api/v1/ai-budget/unit-opening/[ccId]/ending.get'
import pathGet from '../../../server/api/v1/ai-budget/unit-opening/[ccId]/project-path.get'
import type { UnitEnding, UnitProjectPath } from '../../../shared/ai-budget/unit-project-path'

const NOW = new Date('2026-12-08T10:00:00Z')
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

let t: TestDb
const id = { region: '', unitA: '', unitB: '', admin: '', ownerB: '', p1: '', p2: '', phase2: '', later: '', far: '', other: '', projEnding: '', projFollow: '', projFar: '', projOtherUnit: '' }

async function rollup(teammate: string, day: string, usd: number, project: string | null, basis: string, unit: string | null) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${day}::date, tm.id, tm.region_id, tm.org_unit_id, ${unit}::uuid, ${project}::uuid, 'claude-code', 'otel', ${basis}, ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${teammate}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  id.region = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('upp-r1', 'upp-r1') RETURNING id::text AS id`)[0]!.id
  const unit = async (code: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${id.region}::uuid, ${'upp.' + code}::ltree, ${'upp' + code}, ${'Unit ' + code}, 'bu', true) RETURNING id::text AS id`
    )[0]!.id
  id.unitA = await unit('A')
  id.unitB = await unit('B')
  const person = async (key: string, role: string, u: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
        VALUES (${'oid-upp-' + key}, ${key + '@upp.test'}, ${'Person ' + key}, ${role}, ${id.region}::uuid, ${u}::uuid, true, ${NOW.toISOString()}::timestamptz)
        RETURNING id::text AS id`
    )[0]!.id
  id.admin = await person('admin', 'platform-admin', id.unitA)
  id.ownerB = await person('ownerB', 'developer', id.unitB)
  id.p1 = await person('p1', 'developer', id.unitA)
  id.p2 = await person('p2', 'developer', id.unitA)
  id.other = await person('other', 'developer', id.unitA)
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${id.unitB}::uuid, ${id.ownerB}::uuid)`

  const project = async (code: string, u: string, end: string | null) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
        VALUES (${code}, ${'h' + code}, ${'Project ' + code}, 'internal', ${id.region}::uuid, ${u}::uuid, ${end}::timestamptz) RETURNING id::text AS id`
    )[0]!.id
  id.projEnding = await project('UPPEND', id.unitA, '2026-12-31T00:00:00Z')
  id.projFollow = await project('UPPFOL', id.unitA, null)
  id.projFar = await project('UPPFAR', id.unitA, '2027-03-01T00:00:00Z')
  id.projOtherUnit = await project('UPPOTH', id.unitB, '2026-12-20T00:00:00Z')

  for (const [day, usd] of [['2026-09-10', 30], ['2026-10-10', 60], ['2026-11-10', 90]] as const) {
    await rollup(id.p1, day, usd, id.projEnding, 'own-tag', id.unitA)
    await rollup(id.p2, day, usd, id.projEnding, 'own-tag', id.unitA)
  }
  await rollup(id.p1, '2026-08-10', 1000, id.projEnding, 'own-tag', id.unitA)
  await rollup(id.other, '2026-11-12', 5, id.projFar, 'own-tag', id.unitA)

  await t.client`
    INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
    VALUES (${id.p1}::uuid, '*', daterange('2026-12-01', NULL, '[)'), 'own-default', gen_random_uuid(), ${JSON.stringify([{ p: id.projFollow, pct: 100, src: id.projFollow, b: 'own-default' }])}::jsonb),
           (${id.p2}::uuid, '*', daterange('2026-12-01', '2026-12-31', '[)'), 'own-default', gen_random_uuid(), ${JSON.stringify([{ p: id.projFollow, pct: 100, src: id.projFollow, b: 'own-default' }])}::jsonb)`

  const day = (d: string, usd: number, project: string | null, basis: string) => rollup(id.p1, d, usd, project, basis, id.unitA)
  await day('2026-09-05', 41, id.projFollow, 'own-tag')
  await day('2026-09-05', 20, id.projFollow, 'assigned')
  await day('2026-09-05', 20, id.projFollow, 'before-basis')
  await day('2026-09-05', 19, null, 'none')
  await day('2026-12-02', 62, id.projFollow, 'own-tag')
  await day('2026-12-02', 29, null, 'own-tag')
  await day('2026-12-08', 500, id.projFollow, 'none')
  await rollup(id.p2, '2026-12-03', 17, null, 'none', null)
  await rollup(id.ownerB, '2026-12-03', 50, null, 'none', null)
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

function ev(who: 'admin' | 'ownerB', ccId: string): H3Event {
  const key = who === 'admin' ? id.admin : id.ownerB
  const e = routeEvent({
    method: 'GET',
    session: { teammateId: key, email: `${who}@upp.test`, displayName: who, role: who === 'admin' ? 'platform-admin' : 'developer', regionId: id.region, orgPath: 'upp', issuedAt: new Date().toISOString() } as Session,
    params: { ccId },
  })
  e.context.serverClock = resolveServerClock(NOW)
  return e
}

describe('projects ending in the next 30 days', () => {
  it('lists the unit projects ending by day 30 only, with the mean of the last three settled months and the people', async () => {
    const r = (await endingGet(ev('admin', id.unitA))) as UnitEnding
    expect(r.projects.map((p) => p.projectId)).toEqual([id.projEnding])
    expect(r.projects[0]).toMatchObject({ endsOn: '2026-12-30', usageMonthlyUsd: 120, people: 2 })
    expect(r.totalMonthlyUsd).toBe(120)
    expect(r.totalPeople).toBe(2)
  })

  it('what follows counts only people placed on another running project of the unit past the end day', async () => {
    const r = (await endingGet(ev('admin', id.unitA))) as UnitEnding
    expect(r.projects[0]).toMatchObject({ followPeople: 1, followName: 'Project UPPFOL', followOthers: 0 })
  })

  it('an end at 31 Dec 00:00 has 30 Dec as its last day: what follows is read on 31 Dec, the first day after it', async () => {
    const shares = JSON.stringify([{ p: id.projFollow, pct: 100, src: id.projFollow, b: 'own-default' }])
    try {
      await t.client`
        INSERT INTO usage_effective (teammate_id, tool, period, basis, source_id, shares)
        VALUES (${id.p2}::uuid, '*', daterange('2026-12-31', '2027-01-01', '[)'), 'own-default', gen_random_uuid(), ${shares}::jsonb)`
      const r = (await endingGet(ev('admin', id.unitA))) as UnitEnding
      expect(r.projects[0]).toMatchObject({ endsOn: '2026-12-30', followPeople: 2, followName: 'Project UPPFOL' })
    } finally {
      await t.client`DELETE FROM usage_effective WHERE teammate_id = ${id.p2}::uuid AND period = daterange('2026-12-31', '2027-01-01', '[)')`
    }
  })

  it('is scoped: an owner of another unit gets 403 and a project of another unit is not listed', async () => {
    await expect(endingGet(ev('ownerB', id.unitA))).rejects.toMatchObject({ statusCode: 403 })
    const b = (await endingGet(ev('ownerB', id.unitB))) as UnitEnding
    expect(b.projects.map((p) => p.projectId)).toEqual([id.projOtherUnit])
  })
})

describe('how usage found its project', () => {
  it('splits each month by basis, counts the current month to the last settled day only, and gives the sentence', async () => {
    const r = (await pathGet(ev('admin', id.unitA))) as UnitProjectPath
    expect(r.months.map((m) => m.month)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])
    const sep = r.months.find((m) => m.month === '2026-09')!
    expect(sep.usd).toMatchObject({ tagged: 41 + 30 + 30, default: 20, earlier: 20, none: 19 })
    const dec = r.months.find((m) => m.month === '2026-12')!
    expect(dec.partial).toBe(true)
    expect(dec.usd).toEqual({ tagged: 62, default: 0, earlier: 0, none: 29 + 17 })
    expect(r.sentence).toContain("December's usage so far")
  })

  it('counts the untagged work of the unit\'s own people under no project, once, and names its share', async () => {
    const r = (await pathGet(ev('admin', id.unitA))) as UnitProjectPath
    const dec = r.months.find((m) => m.month === '2026-12')!
    expect(dec.usd.none).toBe(46)
    expect(dec.pct?.none).toBeGreaterThan(0)
    expect(r.sentence).toContain(`${dec.pct!.none}% still has no project.`)
    expect(r.sentence).not.toContain('Nothing is left without a project')
    const b = (await pathGet(ev('ownerB', id.unitB))) as UnitProjectPath
    expect(b.months.find((m) => m.month === '2026-12')!.usd.none).toBe(50)
  })

  it('is scoped to the unit the viewer may read', async () => {
    await expect(pathGet(ev('ownerB', id.unitA))).rejects.toMatchObject({ statusCode: 403 })
    const b = (await pathGet(ev('ownerB', id.unitB))) as UnitProjectPath
    expect(b.months.filter((m) => m.month !== '2026-12').every((m) => m.totalUsd === 0)).toBe(true)
  })
})
