import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import { runArchiveLedger, type PartitionExporter } from '../../../server/workers/archive-ledger'
import * as schema from '../../../drizzle/schema'
import { archiveWindow } from '../helpers/archive-window'

let t: TestDb
let regionId = ''
let bu = ''
let proj = ''
let tm = ''

const W = archiveWindow()
const COLD = W.cold
const HOT = W.hot

const okExporter: PartitionExporter = async (_db, part) => ({ rowsExported: part.rows })

async function emit(day: string, cost: string, basis: 'estimated' | 'telemetry-only'): Promise<void> {
  const instanceId = crypto.randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId, principalOid: `oid-${instanceId}`, teammateId: tm,
    projectCodeHash: 'h-P', rawProjectCode: 'P', tool: 'claude-code',
    tsStart: new Date(day), regionId, orgUnitId: bu, costOwningUnitId: bu, attestationState: 'attested',
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId, claudeSessionId: instanceId, teammateId: tm, projectId: proj,
    regionId, orgUnitId: bu, costOwningUnitId: bu, tool: 'claude-code', model: 'opus',
    tokenType: 'output', tokens: 1000n, costUsd: cost,
    fidelityTier: basis === 'estimated' ? 'tier-1' : 'tier-2',
    costBasis: basis, tsEvent: new Date(day), querySource: 'main',
  })
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'cf', displayName: 'R' }).returning()
  regionId = r!.id
  const [b] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'cf.bu', code: 'cf-bu', displayName: 'BU', unitType: 'bu', isCostOwningUnit: true }).returning()
  bu = b!.id
  const [p] = await t.db.insert(schema.project).values({ code: 'P', codeHash: 'h-P', displayName: 'P', type: 'billable', regionId, costOwningUnitId: bu }).returning()
  proj = p!.id
  const [u] = await t.db.insert(schema.teammate).values({ entraOid: 'o-cf', email: 'cf@x.com', regionId, orgUnitId: bu }).returning()
  tm = u!.id
  await emit(COLD, '12', 'estimated')
  await emit(COLD, '8', 'estimated')
  await emit(COLD, '7', 'telemetry-only')
  await emit(HOT, '5', 'estimated')
  await runAggregateRollup(t.db, { backfillDays: 400 })
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const finance = () => t.client<{ v: string }[]>`SELECT COALESCE(round(sum(cost_usd),2),0)::text AS v FROM v_finance_reportable_spend`
const effective = () => t.client<{ v: string }[]>`SELECT COALESCE(round(sum(cost_usd),2),0)::text AS v FROM v_effective_spend`
const effectiveTokens = () => t.client<{ v: string }[]>`SELECT COALESCE(sum(tokens),0)::text AS v FROM v_effective_spend`
const coldFromRollup = () => t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM v_effective_spend WHERE source = 'rollup'`

describe('v_effective_spend cold-fallback', () => {
  it('before any archive: views read raw only (no rollup branch active)', async () => {
    expect(Number((await finance())[0]!.v)).toBe(25)
    expect(Number((await effective())[0]!.v)).toBe(32)
    expect(Number((await coldFromRollup())[0]!.v)).toBe(0)
  })

  it('after archiving the cold partition: same totals, cold now from the rollup, split preserved', async () => {
    const tokensBefore = Number((await effectiveTokens())[0]!.v)

    const r = await runArchiveLedger(t.db, { enabled: true, hotDays: 30, exporter: okExporter })
    expect(r.archived).toContain(W.coldPartition)

    const rawCold = await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM attribution_record WHERE ts_event < ${W.coldMonthEnd}::date`
    expect(Number(rawCold[0]!.v)).toBe(0)

    expect(Number((await finance())[0]!.v)).toBe(25)
    expect(Number((await effective())[0]!.v)).toBe(32)
    expect(Number((await effectiveTokens())[0]!.v)).toBe(tokensBefore)

    expect(Number((await coldFromRollup())[0]!.v)).toBeGreaterThan(0)
    const hotRollup = await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM v_effective_spend WHERE source = 'rollup' AND occurred_at >= ${W.hotMonthStart}::date`
    expect(Number(hotRollup[0]!.v)).toBe(0)

    const coldAdvisoryInFinance = await t.client<{ v: string }[]>`SELECT COALESCE(round(sum(cost_usd),2),0)::text AS v FROM v_finance_reportable_spend WHERE source = 'rollup' AND spend_class = 'indicative'`
    expect(Number(coldAdvisoryInFinance[0]!.v)).toBe(0)

    const wm = await t.client<{ v: string | null }[]>`SELECT to_char(archived_through AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS v FROM ledger_archive_state WHERE id = 'singleton'`
    expect(wm[0]!.v).toBe(W.coldMonthEnd)
  })

  it('C1 regression: a stray row for the dropped month does not make it vanish', async () => {
    await emit(COLD, '999', 'estimated')

    expect(Number((await finance())[0]!.v)).toBe(25)
    expect(Number((await effective())[0]!.v)).toBe(32)
    const rawCold = await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM attribution_record WHERE ts_event < ${W.coldMonthEnd}::date`
    expect(Number(rawCold[0]!.v)).toBe(1)
  })
})
