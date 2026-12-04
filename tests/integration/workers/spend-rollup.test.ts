import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runAggregateRollup, DEFAULT_BACKFILL_DAYS } from '../../../server/workers/aggregate-rollup'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let regionId = ''
let bu = ''
let p1 = ''
let t1 = ''
let t2 = ''

const FREEZE_FLOOR_DAYS = 30
const DAY_AGE_DAYS = Math.round((FREEZE_FLOOR_DAYS + DEFAULT_BACKFILL_DAYS) / 2)
const DAY = new Date(Date.now() - DAY_AGE_DAYS * 86_400_000).toISOString()

if (DAY_AGE_DAYS <= FREEZE_FLOOR_DAYS || DAY_AGE_DAYS >= DEFAULT_BACKFILL_DAYS) {
  throw new Error(
    `DAY_AGE_DAYS=${DAY_AGE_DAYS} must sit strictly between the ${FREEZE_FLOOR_DAYS}-day ` +
      `freeze floor and the ${DEFAULT_BACKFILL_DAYS}-day backfill horizon ` +
      `(aggregate-rollup.ts DEFAULT_BACKFILL_DAYS) — outside that band this suite fails ` +
      `with zeroes for a reason that has nothing to do with the code under test.`,
  )
}

interface Row {
  tm: string
  project: string | null
  tool: string
  model: string
  tokenType: string
  cost: string
  basis: 'estimated' | 'telemetry-only'
  session: string
  activity: string | null
}

async function emit(r: Row): Promise<void> {
  const instanceId = crypto.randomUUID()
  const attested = r.project != null
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: `oid-${r.tm}`,
    teammateId: r.tm,
    projectCodeHash: attested ? `h-${r.project}` : null,
    rawProjectCode: attested ? 'P' : null,
    tool: r.tool,
    tsStart: new Date(DAY),
    regionId,
    orgUnitId: bu,
    costOwningUnitId: attested ? bu : null,
    attestationState: attested ? 'attested' : 'unassigned',
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    claudeSessionId: r.session,
    teammateId: r.tm,
    projectId: r.project,
    regionId,
    orgUnitId: bu,
    costOwningUnitId: r.project ? bu : null,
    tool: r.tool,
    model: r.model,
    tokenType: r.tokenType,
    tokens: 1000n,
    costUsd: r.cost,
    fidelityTier: r.basis === 'telemetry-only' ? 'tier-2' : 'tier-1',
    costBasis: r.basis,
    tsEvent: new Date(DAY),
    activity: r.activity,
    querySource: 'main',
  })
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'sr', displayName: 'R' }).returning()
  regionId = r!.id
  const [b] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'sr.bu', code: 'sr-bu', displayName: 'BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  bu = b!.id
  const projs = await t.db
    .insert(schema.project)
    .values([
      { code: 'P1', codeHash: 'h-P1', displayName: 'P1', type: 'billable', regionId, costOwningUnitId: bu },
      { code: 'P2', codeHash: 'h-P2', displayName: 'P2', type: 'billable', regionId, costOwningUnitId: bu },
    ])
    .returning()
  p1 = projs.find((x) => x.code === 'P1')!.id
  const tms = await t.db
    .insert(schema.teammate)
    .values([
      { entraOid: 'o-t1', email: 't1@x.com', regionId, orgUnitId: bu },
      { entraOid: 'o-t2', email: 't2@x.com', regionId, orgUnitId: bu },
    ])
    .returning()
  t1 = tms.find((x) => x.email === 't1@x.com')!.id
  t2 = tms.find((x) => x.email === 't2@x.com')!.id

  await emit({ tm: t1, project: p1, tool: 'claude-code', model: 'opus', tokenType: 'output', cost: '10', basis: 'estimated', session: 's1', activity: 'coding' })
  await emit({ tm: t1, project: p1, tool: 'claude-code', model: 'opus', tokenType: 'input', cost: '2', basis: 'estimated', session: 's1', activity: 'coding' })
  await emit({ tm: t1, project: p1, tool: 'copilot-cli', model: 'gpt', tokenType: 'input', cost: '5', basis: 'telemetry-only', session: 's2', activity: null })
  await emit({ tm: t2, project: p1, tool: 'claude-code', model: 'sonnet', tokenType: 'output', cost: '8', basis: 'estimated', session: 's3', activity: 'review' })
  await emit({ tm: t1, project: null, tool: 'claude-code', model: 'opus', tokenType: 'output', cost: '3', basis: 'telemetry-only', session: 's4', activity: 'research' })
  await emit({ tm: t1, project: null, tool: 'claude-code', model: 'opus', tokenType: 'output', cost: '1', basis: 'telemetry-only', session: 's5', activity: null })

  await runAggregateRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const num = (rows: { v: string | null }[]): number => Number(rows[0]?.v ?? 0)

describe('spend_rollup_daily — reconstructable persona views from the rollup alone', () => {
  it('totals tie out to the raw ledger (cost + tokens)', async () => {
    const raw = await t.client<{ v: string }[]>`SELECT round(sum(cost_usd),4)::text AS v FROM attribution_record`
    const roll = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),4)::text AS v FROM spend_rollup_daily`
    expect(num(roll)).toBe(num(raw))
    expect(num(roll)).toBe(29)
    const rawTok = await t.client<{ v: string }[]>`SELECT sum(tokens)::text AS v FROM attribution_record`
    const rollTok = await t.client<{ v: string }[]>`SELECT sum(total_tokens)::text AS v FROM spend_rollup_daily`
    expect(num(rollTok)).toBe(num(rawTok))
  })

  it('finance: per-CoU total, indicative split, and spill are all present', async () => {
    const cou = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily WHERE cost_owning_unit_id = ${bu}::uuid`
    expect(num(cou)).toBe(25)
    const indicative = await t.client<{ v: string }[]>`SELECT round(sum(indicative_cost_usd),2)::text AS v FROM spend_rollup_daily`
    expect(num(indicative)).toBe(9)
    const spill = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily WHERE project_id IS NULL`
    expect(num(spill)).toBe(4)
  })

  it('PM: per-contributor spend on a project is reconstructable', async () => {
    const t1OnP1 = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily WHERE project_id = ${p1}::uuid AND teammate_id = ${t1}::uuid`
    expect(num(t1OnP1)).toBe(17)
    const t2OnP1 = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily WHERE project_id = ${p1}::uuid AND teammate_id = ${t2}::uuid`
    expect(num(t2OnP1)).toBe(8)
    const coding = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily WHERE activity = 'coding'`
    expect(num(coding)).toBe(12)
    expect(num(await t.client<{ v: string }[]>`SELECT count(DISTINCT period_start)::text AS v FROM spend_rollup_daily WHERE project_id = ${p1}::uuid`)).toBe(1)
  })

  it('dev: query_source + token_type + model mix derivable', async () => {
    const cells = await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM spend_rollup_daily WHERE teammate_id = ${t1}::uuid AND query_source = 'main'`
    expect(num(cells)).toBeGreaterThan(0)
    const byType = await t.client<{ token_type: string; c: string }[]>`SELECT token_type, round(sum(total_cost_usd),2)::text AS c FROM spend_rollup_daily WHERE teammate_id = ${t1}::uuid GROUP BY token_type ORDER BY token_type`
    expect(byType.length).toBeGreaterThanOrEqual(2)
  })

  it('session companion: distinct sessions per (teammate, project, day)', async () => {
    const t1p1 = await t.client<{ v: string }[]>`SELECT distinct_session_count::text AS v FROM spend_session_daily WHERE teammate_id = ${t1}::uuid AND project_id = ${p1}::uuid`
    expect(num(t1p1)).toBe(2)
    const t2p1 = await t.client<{ v: string }[]>`SELECT distinct_session_count::text AS v FROM spend_session_daily WHERE teammate_id = ${t2}::uuid AND project_id = ${p1}::uuid`
    expect(num(t2p1)).toBe(1)
    const t1spill = await t.client<{ v: string }[]>`SELECT distinct_session_count::text AS v FROM spend_session_daily WHERE teammate_id = ${t1}::uuid AND project_id IS NULL`
    expect(num(t1spill)).toBe(2)
  })

  it('idempotent — re-running does not duplicate or change cells', async () => {
    const before = await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM spend_rollup_daily`
    const beforeS = await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM spend_session_daily`
    await runAggregateRollup(t.db)
    expect(num(await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM spend_rollup_daily`)).toBe(num(before))
    expect(num(await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM spend_session_daily`)).toBe(num(beforeS))
    const roll = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily`
    expect(num(roll)).toBe(29)
  })

  it('freeze-floor — a day below the floor is NOT recomputed or erased (C2)', async () => {
    await emit({ tm: t1, project: p1, tool: 'claude-code', model: 'opus', tokenType: 'output', cost: '7', basis: 'estimated', session: 's9', activity: 'coding' })
    const rawAfter = await t.client<{ v: string }[]>`SELECT round(sum(cost_usd),2)::text AS v FROM attribution_record`
    expect(num(rawAfter)).toBe(36)

    await runAggregateRollup(t.db, { freezeFloorDays: FREEZE_FLOOR_DAYS })

    const roll = await t.client<{ v: string }[]>`SELECT round(sum(total_cost_usd),2)::text AS v FROM spend_rollup_daily`
    expect(num(roll)).toBe(29)
    expect(num(await t.client<{ v: string }[]>`SELECT count(*)::text AS v FROM spend_rollup_daily`)).toBeGreaterThan(0)
  })
})
