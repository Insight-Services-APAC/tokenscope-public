// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { loadAdoptionByUnit } from '../../../server/admin/adoption'
import { loadAdminOverview } from '../../../server/admin/overview'
import type { OverviewScope } from '../../../shared/admin/overview'
import type { ServerClock } from '../../../shared/reports/clock'

let t: TestDb
let regionA = ''
let regionB = ''
const ids: Record<string, string> = {}

const CLOCK: ServerClock = { now: '2026-12-10T08:00:00.000Z', today: '2026-12-10', settledThrough: '2026-12-09' }
const FIRST_OF_MONTH: ServerClock = { now: '2026-12-01T08:00:00.000Z', today: '2026-12-01', settledThrough: '2026-11-30' }
const scopeOf = (regionId: string | null): OverviewScope => ({ kind: regionId ? 'region' : 'all', regionId, name: 'x' })

async function usage(teammateId: string, regionId: string, day: string, projectId: string | null) {
  await t.db.insert(schema.usageRollupDaily).values({
    day, teammateId, regionId, projectId, tool: 'claude-code', usageProvenance: 'device', costUsd: '1', tokens: 10n, recordCount: 1,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  const mkRegion = async (code: string) => {
    const [r] = await t.db.insert(schema.region).values({ code, displayName: `Region ${code}` }).returning()
    return r!.id
  }
  regionA = await mkRegion('adp_a')
  regionB = await mkRegion('adp_b')
  const unit = async (regionId: string, path: string, name: string, cost: boolean) => {
    const [o] = await t.db.insert(schema.orgUnit)
      .values({ regionId, path, code: path.replace(/\./g, '-'), displayName: name, unitType: 'bu', isCostOwningUnit: cost })
      .returning()
    return o!.id
  }
  const bravo = await unit(regionA, 'adp_a.bravo', 'Aardvark', true)
  const alpha = await unit(regionA, 'adp_a.alpha', 'Alpha', true)
  const alphaTeam = await unit(regionA, 'adp_a.alpha.team', 'Alpha Team', false)
  const loose = await unit(regionA, 'adp_a.loose', 'Loose', false)
  const other = await unit(regionB, 'adp_b.other', 'Other', true)
  const person = async (key: string, regionId: string, orgUnitId: string, active = true) => {
    const [tm] = await t.db.insert(schema.teammate)
      .values({ entraOid: `oid-adp-${key}`, email: `adp-${key}@x.test`, role: 'developer', regionId, orgUnitId, isActive: active })
      .returning()
    ids[key] = tm!.id
  }
  await person('a1', regionA, alpha)
  await person('a2', regionA, alphaTeam)
  await person('a3', regionA, alpha)
  await person('b1', regionA, bravo)
  await person('l1', regionA, loose)
  await person('gone', regionA, alpha, false)
  await person('o1', regionB, other)
  const [p] = await t.db.insert(schema.project)
    .values({ code: 'ADP-1', codeHash: 'adp-hash-1', displayName: 'Adp', type: 'client', regionId: regionA, costOwningUnitId: alpha })
    .returning()
  await t.db.insert(schema.instanceAttestation).values([
    { instanceId: '9a1e0000-0000-4000-8000-0000000000a1', principalOid: 'oid-adp-a1', teammateId: ids.a1!, tool: 'claude-code', regionId: regionA, orgUnitId: alpha, attestationState: 'unassigned' },
    { instanceId: '9a1e0000-0000-4000-8000-0000000000a9', principalOid: 'oid-adp-gone', teammateId: ids.gone!, tool: 'claude-code', regionId: regionA, orgUnitId: alpha, attestationState: 'unassigned' },
  ])
  await usage(ids.a1!, regionA, '2026-12-05', p!.id)
  await usage(ids.a2!, regionA, '2026-12-06', null)
  await usage(ids.gone!, regionA, '2026-12-06', p!.id)
  await usage(ids.b1!, regionA, '2026-12-10', p!.id)
  await usage(ids.o1!, regionB, '2026-12-05', null)
  await usage(ids.l1!, regionA, '2026-11-20', null)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('loadAdoptionByUnit', () => {
  it('counts people, devices, usage and project tags per Business Unit, largest first, a sub-unit rolling up to its owner', async () => {
    const r = await loadAdoptionByUnit(t.db, scopeOf(regionA), CLOCK)
    expect(r.through).toBe('2026-12-09')
    expect(r.units.map((u) => u.name)).toEqual(['Alpha', 'Aardvark', 'No Business Unit'])
    expect(r.units[0]).toMatchObject({ people: 3, device: 1, usedAi: 2, tagged: 1 })
    expect(r.units[1]).toMatchObject({ people: 1, device: 0, usedAi: 0, tagged: 0 })
    expect(r.units[2]).toMatchObject({ unitId: null, people: 1, device: 0, usedAi: 0, tagged: 0 })
  })

  it('adds up to the Teammates fact, and leaves out another region and inactive people', async () => {
    const a = await loadAdoptionByUnit(t.db, scopeOf(regionA), CLOCK)
    const overview = await loadAdminOverview(t.db, { role: 'admin', regionId: regionA }, CLOCK)
    expect(a.units.reduce((s, u) => s + u.people, 0)).toBe(overview.facts.teammates)
    expect(a.units.map((u) => u.name)).not.toContain('Other')
    const all = await loadAdoptionByUnit(t.db, scopeOf(null), CLOCK)
    const platform = await loadAdminOverview(t.db, { role: 'platform-admin', regionId: regionA }, CLOCK)
    expect(all.units.reduce((s, u) => s + u.people, 0)).toBe(platform.facts.teammates)
    expect(all.units.map((u) => u.name)).toContain('Other')
  })

  it('keeps every later column a subset of People', async () => {
    for (const scope of [scopeOf(regionA), scopeOf(null)]) {
      const r = await loadAdoptionByUnit(t.db, scope, CLOCK)
      for (const u of r.units) {
        expect(u.device).toBeLessThanOrEqual(u.people)
        expect(u.usedAi!).toBeLessThanOrEqual(u.people)
        expect(u.tagged!).toBeLessThanOrEqual(u.usedAi!)
      }
    }
  })

  it('shows nulls for usage columns while no day of the month is settled', async () => {
    const r = await loadAdoptionByUnit(t.db, scopeOf(regionA), FIRST_OF_MONTH)
    expect(r.through).toBeNull()
    expect(r.units[0]).toMatchObject({ name: 'Alpha', people: 3, device: 1, usedAi: null, tagged: null })
  })
})
