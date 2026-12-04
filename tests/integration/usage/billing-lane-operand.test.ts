// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { detectOverEmission } from '../../../server/usage/over-emission-detection'
import { computeAbDecomposition } from '../../../server/usage/ab-decomposition'
import { completeProjectSpend } from '../../../server/usage/complete-spend'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let instanceId = ''
let projectId = ''

const WINDOW = { startDate: '2026-07-01', endDate: '2026-07-31' }
const DECOMP_WINDOW = { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' }

type Lane = 'provider-billed' | 'self-billed' | 'unknown'

async function bill(day: string, costUsd: string, tokens = 0): Promise<void> {
  await t.db.insert(schema.actualSpend).values({
    teammateId,
    date: day,
    tool: 'claude-code',
    inputTokens: BigInt(tokens),
    outputTokens: 0n,
    costUsd,
    source: `api:${randomUUID().slice(0, 8)}`,
  })
}

async function otel(
  day: string,
  costUsd: string,
  opts: { lane?: Lane; conv?: string; tokens?: number; projectId?: string } = {},
): Promise<string> {
  const conv = opts.conv ?? `conv-${randomUUID().slice(0, 8)}`
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    claudeSessionId: conv,
    teammateId,
    regionId,
    orgUnitId,
    projectId: opts.projectId ?? null,
    costOwningUnitId: opts.projectId ? orgUnitId : null,
    tool: 'claude-code',
    model: 'opus',
    tokenType: 'output',
    tokens: BigInt(opts.tokens ?? 0),
    costUsd,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(`${day}T12:00:00.000Z`),
    sourceRunId: randomUUID(),
    ...(opts.lane ? { billingLane: opts.lane } : {}),
  })
  return conv
}

async function quarantine(conv: string, day: string): Promise<void> {
  await t.db.insert(schema.sessionQuarantine).values({
    conversationId: conv,
    instanceId,
    teammateId,
    regionId,
    orgUnitId,
    sessionTsStart: new Date(`${day}T12:00:00.000Z`),
    sessionTsEnd: new Date(`${day}T12:00:00.000Z`),
    instanceTsStart: new Date('2026-07-01T00:00:00.000Z'),
    reason: 'api-uncorroborated',
  })
}

async function residual(day: string): Promise<{ cost: number; tokens: number }> {
  const [row] = await t.client<{ cost_usd: string; tokens: string }[]>`
    SELECT cost_usd::text AS cost_usd, tokens::text AS tokens
      FROM unaccounted_usage
     WHERE teammate_id = ${teammateId}::uuid AND day = ${day}::date AND tool = 'claude-code'`
  return { cost: Number(row?.cost_usd ?? 0), tokens: Number(row?.tokens ?? 0) }
}

async function reset(): Promise<void> {
  await t.client`DELETE FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM session_quarantine WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ln', displayName: 'Lane' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ln', code: 'ln-bu', displayName: 'Lane BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ln', email: 'ln@example.com', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'LN-P', codeHash: 'h-ln-p', displayName: 'Lane Project', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = p!.id
  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: 'oid-ln',
    teammateId,
    projectCodeHash: 'h-ln-p',
    rawProjectCode: 'LN-P',
    tool: 'claude-code',
    tsStart: new Date('2026-07-01T00:00:00Z'),
    regionId,
    orgUnitId,
  })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(reset)

describe("'unknown' reproduces today's behaviour exactly (§1)", () => {
  it('an all-unknown cell and the same cell stamped provider-billed produce identical §A and budget figures', async () => {
    const DAY = '2026-07-02'
    const figures = async () => ({
      residual: await residual(DAY),
      sectionA: (
        await t.client<{ total: string }[]>`
          SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
           WHERE ts_event >= '2026-07-01'::timestamptz AND ts_event < '2026-08-01'::timestamptz`
      )[0]!.total,
      projectSpend: [
        ...(await completeProjectSpend(t.db, { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' })),
      ],
    })

    const seed = async (lane?: Lane) => {
      await reset()
      await bill(DAY, '100.00', 1000)
      await otel(DAY, '35.00', { lane, tokens: 200, projectId })
      await otel(DAY, '25.00', { lane, tokens: 150, projectId })
      await reconcileUnaccountedUsage(t.db, WINDOW)
    }

    await seed()
    const asUnknown = await figures()
    expect(asUnknown.residual).toEqual({ cost: 40, tokens: 650 })
    expect(asUnknown.projectSpend).toHaveLength(1)
    expect(asUnknown.projectSpend[0]![1].costUsd).toBe(60)

    await seed('provider-billed')
    expect(await figures()).toEqual(asUnknown)
  })
})

describe('per-cell completeness (§9)', () => {
  it('a PARTIAL cell keeps the OLD operand; the same cell, fully stamped, uses the new one', async () => {
    const DAY = '2026-07-05'
    await bill(DAY, '100.00', 1000)
    const stillUnknown = await otel(DAY, '40.00', { tokens: 300 })
    await otel(DAY, '20.00', { lane: 'self-billed', tokens: 100 })

    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await residual(DAY)).toEqual({ cost: 40, tokens: 600 })

    await t.client`
      UPDATE attribution_record SET billing_lane = 'provider-billed'
       WHERE teammate_id = ${teammateId}::uuid AND claude_session_id = ${stillUnknown}`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await residual(DAY)).toEqual({ cost: 60, tokens: 700 })
  })

  it('a QUARANTINED unknown row does not vote on completeness', async () => {
    const DAY = '2026-07-08'
    await bill(DAY, '100.00', 1000)
    const forged = await otel(DAY, '30.00', { tokens: 500 })
    await quarantine(forged, DAY)
    await otel(DAY, '20.00', { lane: 'self-billed', tokens: 100 })
    await otel(DAY, '40.00', { lane: 'provider-billed', tokens: 300 })

    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await residual(DAY)).toEqual({ cost: 60, tokens: 700 })
  })
})

describe('one operand, three consumers (§7)', () => {
  it('a self-billed row is excluded from unaccounted_usage, over_emission AND the A/B decomposition', async () => {
    const DAY = '2026-07-12'
    await bill(DAY, '100.00', 1000)
    await otel(DAY, '50.00', { lane: 'provider-billed', tokens: 400 })
    await otel(DAY, '500.00', { lane: 'self-billed', tokens: 9000 })

    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await residual(DAY)).toEqual({ cost: 50, tokens: 600 })

    const over = await detectOverEmission(t.db, WINDOW)
    expect(over.flagged).toBe(0)
    const flags = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM over_emission WHERE teammate_id = ${teammateId}::uuid`
    expect(Number(flags[0]!.n)).toBe(0)

    const decomp = await computeAbDecomposition(t.db, DECOMP_WINDOW)
    expect(Number(decomp.terms.floor)).toBe(0)
  })

  it('COST and TOKENS leave together — one row cannot describe two populations', async () => {
    const DAY = '2026-07-15'
    await bill(DAY, '100.00', 1000)
    await otel(DAY, '50.00', { lane: 'provider-billed', tokens: 400 })
    await otel(DAY, '500.00', { lane: 'self-billed', tokens: 9000 })
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await residual(DAY)).toEqual({ cost: 50, tokens: 600 })
  })
})

describe('§B is untouched (§15)', () => {
  it('CHARGEBACK AMOUNTS are byte-identical across both lanes', async () => {
    const DAY = '2026-07-20'
    await bill(DAY, '100.00', 1000)
    await otel(DAY, '60.00', { lane: 'provider-billed', tokens: 400, projectId })
    await otel(DAY, '40.00', { lane: 'self-billed', tokens: 300, projectId })

    const snapshot = async () => ({
      billChargeback: await t.client<{ tool: string; bill_usd: string }[]>`
        SELECT tool, bill_usd::text AS bill_usd FROM v_finance_bill_chargeback
         WHERE teammate_id = ${teammateId}::uuid AND period_date = ${DAY}::date ORDER BY tool`,
      chargebackMonth: await t.client<{ tool: string; charge_usd: string }[]>`
        SELECT tool, charge_usd::text AS charge_usd FROM v_finance_chargeback_month
         WHERE cost_owning_unit_id = ${orgUnitId}::uuid AND period_month = '2026-07-01'::date
         ORDER BY tool`,
    })

    const before = await snapshot()
    expect(before.billChargeback).toHaveLength(1)
    expect(Number(before.billChargeback[0]!.bill_usd)).toBe(100)
    expect(before.chargebackMonth.some((r) => Number(r.charge_usd) > 0)).toBe(true)

    await t.client`
      UPDATE attribution_record
         SET billing_lane = CASE WHEN billing_lane = 'self-billed' THEN 'provider-billed' ELSE 'self-billed' END
       WHERE teammate_id = ${teammateId}::uuid`

    expect(await snapshot()).toEqual(before)
  })
})
