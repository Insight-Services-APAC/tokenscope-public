// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import {
  completeProjectModelMix,
  completeProjectModelSeries,
  completeProjectModelSeriesPair,
  type SpendWindow,
} from '../../../server/usage/complete-spend'
import { fetchModelSeries, fetchWindowTotals } from '../../../server/usage/consumption'
import {
  modelBucketKind,
  UNATTRIBUTED_MODEL_LABEL,
} from '../../../shared/reports/model-attribution'

let t: TestDb
let regionId: string
let orgUnitId: string
let devId: string
let projectA: string
let projectB: string
let fillParentId: string
let fillParent2Id: string
const INSTANCE = randomUUID()

const ANCHOR = new Date(Date.now() - 60_000)
const dayOf = (d: Date): string => d.toISOString().slice(0, 10)
const FILL_DAY = dayOf(ANCHOR)
const FILL_DAY_2 = dayOf(new Date(ANCHOR.getTime() - 86_400_000))

const windowOf = (days: number): SpendWindow => ({
  startIso: new Date(ANCHOR.getTime() - days * 86_400_000).toISOString(),
  endIso: new Date(ANCHOR.getTime() + 60_000).toISOString(),
})
const WIN = windowOf(30)

beforeAll(async () => {
  t = await startTestDb()
  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'apac-pmm', displayName: 'APAC' })
    .returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'apac.pmm', code: 'pmm', displayName: 'PMM', unitType: 'bu' })
    .returning()
  orgUnitId = bu!.id
  const [dev] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-pmm-dev', email: 'pmm.dev@example.com', regionId, orgUnitId })
    .returning()
  devId = dev!.id

  const mkProject = async (code: string) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({
        code,
        codeHash: `h-${code.toLowerCase()}`,
        displayName: code,
        type: 'billable',
        regionId,
        costOwningUnitId: orgUnitId,
      })
      .returning()
    return p!.id
  }
  projectA = await mkProject('PMM-A')
  projectB = await mkProject('PMM-B')

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-pmm-dev',
    teammateId: devId,
    projectCodeHash: 'h-pmm-a',
    rawProjectCode: 'PMM-A',
    tool: 'claude-code',
    sessionTokenHash: `tok-pmm-${INSTANCE}`,
    tsStart: ANCHOR,
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })

  const otel = (projectId: string, model: string, costUsd: string, tokens: number) =>
    t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: `conv-pmm-${randomUUID().slice(0, 8)}`,
      teammateId: devId,
      projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'claude-code',
      model,
      tokenType: 'output',
      tokens: BigInt(tokens),
      costUsd,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: ANCHOR,
      sourceRunId: randomUUID(),
    })
  await otel(projectA, 'claude-fable-5', '1.000000', 1000)
  await otel(projectA, 'claude-fable-5', '1.000000', 1000)
  await otel(projectB, 'claude-fable-5', '2.000000', 1000)
  await otel(projectB, 'claude-haiku-4-5', '0.500000', 500)

  const [p1] = await t.db
    .insert(schema.unaccountedUsage)
    .values({
      teammateId: devId,
      regionId,
      orgUnitId,
      day: FILL_DAY,
      tool: 'claude-code',
      costUsd: '10.000000',
      tokens: 5000n,
      projectId: projectA,
    })
    .returning()
  fillParentId = p1!.id
  await t.db.insert(schema.unaccountedUsageModel).values([
    { unaccountedUsageId: fillParentId, model: 'claude-fable-5', costUsd: '4.000000', tokens: 2000n },
    { unaccountedUsageId: fillParentId, model: 'claude-haiku-4-5', costUsd: '5.000000', tokens: 2500n },
  ])

  const [p2] = await t.db
    .insert(schema.unaccountedUsage)
    .values({
      teammateId: devId,
      regionId,
      orgUnitId,
      day: FILL_DAY_2,
      tool: 'claude-code',
      costUsd: '2.500000',
      tokens: 0n,
      projectId: projectA,
      modelGapReason: 'awaiting-provider-detail',
    })
    .returning()
  fillParent2Id = p2!.id

  await t.db.insert(schema.actualSpend).values({
    teammateId: devId,
    date: FILL_DAY,
    tool: 'claude-ai',
    inputTokens: 100n,
    outputTokens: 100n,
    costUsd: '7.770000',
    source: `api:${randomUUID().slice(0, 8)}`,
  })

  await runAggregateRollup(t.db)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('project model mix reads the §A lane, windowed and reason-typed (D7 + W3 D27.4)', () => {
  it('a tagged fill day’s child models appear in mix.by_model with their measured dollars', async () => {
    const mix = await completeProjectModelMix(t.db, projectA, WIN)
    expect(mix).toEqual([
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '6.00', tokens: 4000, gap_reason: null },
      { key: 'claude-haiku-4-5', label: 'claude-haiku-4-5', cost_usd: '5.00', tokens: 2500, gap_reason: null },
      {
        key: '__null_model:awaiting-provider-detail',
        label: 'Awaiting provider detail',
        cost_usd: '2.50',
        tokens: 0,
        gap_reason: 'awaiting-provider-detail',
      },
      {
        key: '__null_model:unmodelled-provider-cost',
        label: UNATTRIBUTED_MODEL_LABEL,
        cost_usd: '1.00',
        tokens: 500,
        gap_reason: 'unmodelled-provider-cost',
      },
    ])
  })

  it('every remainder is a __-sentinel row the classifier keeps OUT of the ranking (fix 3)', async () => {
    const mix = await completeProjectModelMix(t.db, projectA, WIN)
    for (const row of mix) {
      if (row.gap_reason != null) {
        expect(row.key.startsWith('__')).toBe(true)
        expect(modelBucketKind(row.key)).toBe('remainder')
      } else {
        expect(modelBucketKind(row.key)).toBe('model')
      }
    }
    expect(mix.filter((m) => modelBucketKind(m.key) === 'model').map((m) => m.key)).toEqual([
      'claude-fable-5',
      'claude-haiku-4-5',
    ])
  })

  it('series_by_model carries the fill day’s models on the fill day, remainders reason-labelled per day', async () => {
    const series = await completeProjectModelSeries(t.db, projectA, WIN)
    const rows = (day: string) => series.filter((r) => r.day === day)
    expect(rows(FILL_DAY)).toEqual(
      expect.arrayContaining([
        { day: FILL_DAY, model: 'claude-fable-5', cost_usd: '6.00' },
        { day: FILL_DAY, model: 'claude-haiku-4-5', cost_usd: '5.00' },
        { day: FILL_DAY, model: UNATTRIBUTED_MODEL_LABEL, cost_usd: '1.00' },
      ]),
    )
    expect(rows(FILL_DAY)).toHaveLength(3)
    expect(rows(FILL_DAY_2)).toEqual([
      { day: FILL_DAY_2, model: 'Awaiting provider detail', cost_usd: '2.50' },
    ])
    expect(series.map((r) => r.day)).toEqual([...series.map((r) => r.day)].sort())
  })

  it('arm 3 never reaches a project mix (project_id NULL by construction)', async () => {
    const mix = await completeProjectModelMix(t.db, projectA, WIN)
    const total = mix.reduce((a, m) => a + Number(m.cost_usd), 0)
    expect(total).toBeCloseTo(14.5, 6)
    expect(mix.some((m) => m.cost_usd === '7.77')).toBe(false)
  })

  it('an OTel-only project is unchanged: the lane read’s named rows equal the old aggregate read', async () => {
    const laneMix = await completeProjectModelMix(t.db, projectB, WIN)
    const aggMix = (await fetchWindowTotals(t.db, 'project', projectB, 30)).by_model
    expect(laneMix.map((m) => ({ model: m.label, tokens: m.tokens, cost_usd: m.cost_usd }))).toEqual(
      aggMix,
    )
    expect(laneMix).toEqual([
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '2.00', tokens: 1000, gap_reason: null },
      { key: 'claude-haiku-4-5', label: 'claude-haiku-4-5', cost_usd: '0.50', tokens: 500, gap_reason: null },
    ])

    const bySeriesKey = (a: { day: string; model: string }, b: { day: string; model: string }) =>
      a.day.localeCompare(b.day) || a.model.localeCompare(b.model)
    const laneSeries = [...(await completeProjectModelSeries(t.db, projectB, WIN))].sort(bySeriesKey)
    const aggSeries = [...(await fetchModelSeries(t.db, 'project', projectB, 30))].sort(bySeriesKey)
    expect(laneSeries).toEqual(aggSeries)
  })

  it('the mix follows its WINDOW BOUNDS (r1-H9): a bound that excludes a day excludes its models', async () => {
    const upToYesterday: SpendWindow = {
      startIso: new Date(ANCHOR.getTime() - 30 * 86_400_000).toISOString(),
      endIso: `${FILL_DAY}T00:00:00.000Z`,
    }
    const mix = await completeProjectModelMix(t.db, projectA, upToYesterday)
    expect(mix).toEqual([
      {
        key: '__null_model:awaiting-provider-detail',
        label: 'Awaiting provider detail',
        cost_usd: '2.50',
        tokens: 0,
        gap_reason: 'awaiting-provider-detail',
      },
    ])
    const series = await completeProjectModelSeries(t.db, projectA, upToYesterday)
    expect(series.every((r) => r.day < FILL_DAY)).toBe(true)
  })

  it('the series pair (issue 741) is row for row what each window reads alone', async () => {
    const fillMidnight = `${FILL_DAY}T00:00:00.000Z`
    const next = `${dayOf(new Date(ANCHOR.getTime() + 86_400_000))}T00:00:00.000Z`
    const a: SpendWindow = { startIso: fillMidnight, endIso: next }
    const b: SpendWindow = { startIso: `${dayOf(new Date(ANCHOR.getTime() - 30 * 86_400_000))}T00:00:00.000Z`, endIso: fillMidnight }
    const [pa, pb] = await completeProjectModelSeriesPair(t.db, projectA, a, b)
    expect(pa).toEqual(await completeProjectModelSeries(t.db, projectA, a))
    expect(pb).toEqual(await completeProjectModelSeries(t.db, projectA, b))
    expect(pa.some((r) => r.day === FILL_DAY)).toBe(true)
    expect(pb.some((r) => r.day === FILL_DAY)).toBe(false)
    expect(pb.some((r) => r.day === FILL_DAY_2)).toBe(true)
    expect(pa.some((r) => r.day === FILL_DAY_2)).toBe(false)
    const [pw] = await completeProjectModelSeriesPair(t.db, projectA, WIN, a)
    expect(pw).toEqual(await completeProjectModelSeries(t.db, projectA, WIN))
  })

  it('untagging the fill days removes their models from the mix; re-tagging restores them', async () => {
    await t.db
      .update(schema.unaccountedUsage)
      .set({ projectId: null })
      .where(eq(schema.unaccountedUsage.id, fillParentId))
    await t.db
      .update(schema.unaccountedUsage)
      .set({ projectId: null })
      .where(eq(schema.unaccountedUsage.id, fillParent2Id))

    const untagged = await completeProjectModelMix(t.db, projectA, WIN)
    expect(untagged).toEqual([
      { key: 'claude-fable-5', label: 'claude-fable-5', cost_usd: '2.00', tokens: 2000, gap_reason: null },
    ])
    const untaggedSeries = await completeProjectModelSeries(t.db, projectA, WIN)
    expect(untaggedSeries.every((r) => r.model === 'claude-fable-5')).toBe(true)

    await t.db
      .update(schema.unaccountedUsage)
      .set({ projectId: projectA })
      .where(eq(schema.unaccountedUsage.id, fillParentId))
    const retagged = await completeProjectModelMix(t.db, projectA, WIN)
    expect(retagged.map((m) => m.key)).toEqual([
      'claude-fable-5',
      'claude-haiku-4-5',
      '__null_model:unmodelled-provider-cost',
    ])
  })
})
