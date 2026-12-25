import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import { ONE_PROJECT_PAGE, completeOneProjectSpend, type SpendWindow } from '../../../server/usage/complete-spend'
import { spendByActivity, spendByTool, spendCube, type CubeNames, type SpendClock, type SpendQuery } from '../../../server/usage/spend'
import { resolveProjectOwnGate, resolveRollupGate } from '../../../server/usage/rollup-gate'
import type { SpendCube } from '../../../shared/schemas/my-month'

let t: TestDb
let regionId = ''
let orgUnitId = ''
const tm: Record<'a' | 'b', string> = { a: '', b: '' }
const proj: Record<'p1' | 'p2', string> = { p1: '', p2: '' }
const INSTANCE = randomUUID()

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const WIN: SpendWindow = { startIso: `${d(30)}T00:00:00.000Z`, endIso: `${d(-1)}T00:00:00.000Z` }
const CLOCK: SpendClock = { now: `${d(0)}T23:00:00.000Z`, today: d(0), settledThrough: d(1) }

async function fill(teammateId: string, day: string, tool: string, surface: string, cost: string, o: { projectId?: string; activity?: string; tokens?: bigint } = {}) {
  await t.db.insert(schema.unaccountedUsage).values({
    teammateId, regionId, orgUnitId, day, tool, surface, costUsd: cost, tokens: o.tokens ?? 100n,
    projectId: o.projectId ?? null, activity: o.activity ?? null, projectBasis: o.projectId ? 'person-tag' : null,
  })
}
async function otel(teammateId: string, projectId: string | null, day: string, model: string, cost: string, activity: string | null, unpriced = false) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE, claudeSessionId: `conv-${randomUUID().slice(0, 8)}`, teammateId, projectId, regionId, orgUnitId,
    costOwningUnitId: orgUnitId, tool: 'claude-code', model, tokenType: 'output', tokens: 500n, costUsd: cost, activity,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${day}T00:00:30.000Z`), sourceRunId: randomUUID(),
    metadata: unpriced ? { cost_availability: 'rate-unavailable' } : null,
  })
}

const savedOffer = process.env.NUXT_PREVIEW_FEATURES

beforeAll(async () => {
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  t = await startTestDb()
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'cube', displayName: 'CUBE' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'cube', code: 'cube-bu', displayName: 'CUBE', unitType: 'bu', isCostOwningUnit: true }).returning()
  orgUnitId = ou!.id
  for (const k of ['a', 'b'] as const) {
    const [p] = await t.db.insert(schema.teammate).values({ entraOid: `oid-cube-${k}`, email: `${k}@cube.test`, displayName: `Person ${k.toUpperCase()}`, regionId, orgUnitId }).returning()
    tm[k] = p!.id
  }
  for (const k of ['p1', 'p2'] as const) {
    const [p] = await t.db.insert(schema.project).values({ code: `CUBE-${k}`, codeHash: `h-cube-${k}`, displayName: `Cube ${k}`, type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
    proj[k] = p!.id
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-cube-a', teammateId: tm.a, projectCodeHash: 'h-cube-p1', rawProjectCode: 'CUBE-p1',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date(`${d(90)}T00:00:00Z`), regionId, orgUnitId, costOwningUnitId: orgUnitId,
  })
  await otel(tm.a, proj.p1, d(12), 'claude-fable-5', '3.111111', 'Build')
  await otel(tm.a, proj.p1, d(12), 'claude-sonnet-5', '1.005', null)
  await otel(tm.a, proj.p2, d(11), 'claude-fable-5', '2.222222', 'review')
  await otel(tm.a, null, d(11), 'claude-fable-5', '0.333333', null)
  await otel(tm.a, proj.p1, d(10), 'claude-fable-5', '0', 'Build', true)
  await otel(tm.a, proj.p1, d(0), 'claude-fable-5', '4.5', null)
  // why(invariant): a provider day with a code-review row that names no kind of work, and one of another person on the same project
  await fill(tm.a, d(9), 'copilot-cli', 'interactive', '20', { projectId: proj.p1, activity: 'Build' })
  await fill(tm.a, d(9), 'copilot-cli', 'code-review', '7', { projectId: proj.p1 })
  await fill(tm.a, d(9), 'copilot-agent', 'coding-agent', '4', { projectId: proj.p1 })
  await fill(tm.b, d(9), 'copilot-cli', 'code-review', '5', { projectId: proj.p1 })
  await fill(tm.b, d(8), 'claude-code', 'interactive', '10')
  await fill(tm.b, d(7), 'copilot-cli', 'code-review', '3')
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`INSERT INTO usage_assignment (status, created_by, from_day) VALUES ('active', ${tm.a}::uuid, ${d(40)}::date) RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.p1}::uuid, 60)`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.p2}::uuid, 40)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${tm.b}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })
  const m365 = (day: string) => t.client`INSERT INTO m365_person_day (teammate_id, day, credits) VALUES (${tm.a}::uuid, ${day}::date, 150)`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-00000000aaaa', 'Contoso')`
  await t.client`INSERT INTO m365_user_day (day, state) VALUES (${d(13)}::date, 'complete'), (${d(45)}::date, 'complete')`
  await m365(d(13))
  await m365(d(45))
  await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', date_trunc('month', ${d(13)}::date)::date, 0.01)`
  await otel(tm.a, proj.p1, d(50), 'claude-fable-5', '6', 'Build')
  await buildUsageRollup(t.db)
}, 300_000)
afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  if (t) await stopTestDb(t)
}, 30_000)

const sum = (cube: SpendCube, keep: (c: SpendCube['cells'][number]) => boolean = () => true): number =>
  cube.cells.filter(keep).reduce((a, c) => a + c[6], 0)
const cents = (n: number): number => Math.round(n * 100)
const by = (cube: SpendCube, field: 1 | 2 | 4 | 5, list: ReadonlyArray<{ key: string }>): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const c of cube.cells) {
    const key = c[field] === -1 ? 'none' : list[c[field]]!.key
    out[key] = (out[key] ?? 0) + c[6]
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, cents(v)]))
}

async function person(window: SpendWindow, gated: boolean): Promise<SpendQuery> {
  const gate = gated ? await resolveRollupGate(t.db, window, CLOCK.now, tm.a) : null
  return { scope: { teammateId: tm.a, gate }, window, clock: CLOCK }
}
async function project(window: SpendWindow, gated: boolean): Promise<SpendQuery> {
  const own = gated ? await resolveProjectOwnGate(t.db, CLOCK.now, proj.p1, [window.startIso]) : null
  return { scope: { projectIds: [proj.p1], read: { ...ONE_PROJECT_PAGE, own } }, window, clock: CLOCK }
}

async function matchesReaders(q: SpendQuery, names?: CubeNames) {
  const { cube } = await spendCube(t.db, q, { axis: 'day', names })
  const byTool = await spendByTool(t.db, q)
  const byActivity = await spendByActivity(t.db, q)
  expect(cents(sum(cube))).toBe(cents(byTool.totalUsd))
  expect(by(cube, 2, cube.tools)).toEqual(Object.fromEntries(byTool.rows.map((r) => [r.key, cents(r.usd)])))
  const kinds = Object.fromEntries(byActivity.rows.filter((r) => cents(r.usd) !== 0).map((r) => [r.dims.activity ?? 'none', cents(r.usd)]))
  expect(by(cube, 4, cube.kinds)).toEqual(kinds)
  cube.points.forEach((day, i) => {
    expect(cents(sum(cube, (c) => c[0] === i)), day).toBe(cents(byTool.days.find((x) => x.key === day)?.usd ?? 0))
  })
  return cube
}

describe('spendCube adds up to what the existing readers say', () => {
  for (const gated of [false, true]) {
    it(`a person, ${gated ? 'settled days from the rollup' : 'all live'}`, async () => {
      const cube = await matchesReaders(await person(WIN, gated))
      expect(cube.points).toHaveLength(31)
      expect(cube.partial).toBe(d(0))
      expect(cube.tools.map((x) => x.key).sort()).toEqual(['claude', 'github-copilot', 'm365-copilot'])
      expect(cube.unpriced_tools.map((i) => cube.tools[i]!.key)).toEqual(['claude'])
      expect(cube.projects.map((p) => p.key).sort()).toEqual(['CUBE-p1', 'CUBE-p2'])
      expect(cube.people).toEqual([])
      // why(invariant): the unlabelled review row of $7 is Review, on its own project and day
      const review = cube.kinds.findIndex((k) => k.key === 'review')
      const nine = cube.points.indexOf(d(9))
      expect(cents(sum(cube, (c) => c[0] === nine && c[4] === review))).toBe(700)
    })

    it(`a project, ${gated ? 'settled days from the rollup' : 'all live'}`, async () => {
      const q = await project(WIN, gated)
      const cube = await matchesReaders(q, { everyone: true, viewer: null })
      expect(cents(sum(cube))).toBe(cents((await completeOneProjectSpend(t.db, proj.p1, WIN, q.scope.read)).costUsd))
      expect(cube.people.map((p) => p.label).sort()).toEqual(['Person A', 'Person B'])
    })
  }

  it('keeps a cell of no money where the usage has no price, and drops every other one', async () => {
    await otel(tm.a, proj.p2, d(6), 'claude-fable-5', '0', 'Build')
    for (const gated of [false, true]) {
      const { cube } = await spendCube(t.db, await person(WIN, gated), { axis: 'day' })
      const zero = cube.cells.filter((c) => c[6] === 0)
      expect(zero.map((c) => [cube.points[c[0]], cube.projects[c[1]]?.key, cube.kinds[c[4]]?.key])).toContainEqual([d(10), 'CUBE-p1', 'build'])
      expect(cube.cells.some((c) => cube.points[c[0]] === d(6))).toBe(false)
    }
  })

  it('below the archive floor the days still add up', async () => {
    await t.client`INSERT INTO provider_usage_archive_state (id, archived_through) VALUES ('singleton', ${d(20)}::date)
      ON CONFLICT (id) DO UPDATE SET archived_through = EXCLUDED.archived_through`
    const long: SpendWindow = { startIso: `${d(60)}T00:00:00.000Z`, endIso: WIN.endIso }
    try {
      for (const gated of [false, true]) {
        await matchesReaders(await person(long, gated))
        await matchesReaders(await project(long, gated), { everyone: true, viewer: null })
      }
    } finally {
      await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })

  it('by month, the same money sits on month points', async () => {
    const q = await person({ startIso: `${d(60).slice(0, 7)}-01T00:00:00.000Z`, endIso: WIN.endIso }, false)
    const { cube } = await spendCube(t.db, q, { axis: 'month' })
    expect(cube.points.at(-1)).toBe(d(0).slice(0, 7))
    expect(cube.partial).toBe(d(0).slice(0, 7))
    expect(cents(sum(cube))).toBe(cents((await spendByTool(t.db, q)).totalUsd))
  })
})

describe('who a project cube names', () => {
  it('a member of the project is shown everyone, but never an assigned person', async () => {
    const q = await project(WIN, true)
    const { cube } = await spendCube(t.db, q, { axis: 'day', names: { everyone: true, viewer: tm.a } })
    const people = by(cube, 5, cube.people)
    const spend = await completeOneProjectSpend(t.db, proj.p1, WIN, q.scope.read)
    expect(spend.assignedUsd).toBeGreaterThan(0)
    expect(people.none).toBe(cents(spend.assignedUsd))
  })

  it('anyone else sees their own rows and one unnamed remainder', async () => {
    const q = await project(WIN, true)
    const { cube } = await spendCube(t.db, q, { axis: 'day', names: { everyone: false, viewer: tm.b } })
    expect(cube.people.map((p) => p.key)).toEqual([tm.b])
    expect(cents(sum(cube, (c) => c[5] === -1))).toBeGreaterThan(0)
    const nobody = await spendCube(t.db, q, { axis: 'day' })
    expect(nobody.cube.people).toEqual([])
    expect(cents(sum(nobody.cube))).toBe(cents(sum(cube)))
  })
})
