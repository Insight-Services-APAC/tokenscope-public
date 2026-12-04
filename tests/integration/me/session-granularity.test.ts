// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  fetchBreakdownCells,
  fetchQuerySourceSplit,
  pivotByModel,
  pivotByTokenType,
  pricedPerLane,
  sessionLaneView,
} from '../../../server/usage/breakdowns'

let t: TestDb
let devId: string
let otherId: string
let regionId: string
let orgUnitId: string
let projectId: string
const INSTANCE = randomUUID()
const CONV = 'conv-gran-api-1'
const COPILOT_INSTANCE = randomUUID()
const COPILOT_CONV = 'conv-gran-copilot-1'
const LEGACY_COPILOT_CONV = 'conv-gran-copilot-legacy'
const INSTANCE_KEYED_INSTANCE = randomUUID()

beforeAll(async () => {
  t = await startTestDb()

  const [region] = await t.db.insert(schema.region).values({ code: 'apac-g', displayName: 'APAC' }).returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'apac.gran', code: 'gran', displayName: 'Gran', unitType: 'bu' })
    .returning()
  orgUnitId = bu!.id
  const [dev] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-dev-g', email: 'dev.gran@example.com', regionId, orgUnitId })
    .returning()
  devId = dev!.id
  const [other] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-other-g', email: 'other.gran@example.com', regionId, orgUnitId })
    .returning()
  otherId = other!.id
  const [proj] = await t.db
    .insert(schema.project)
    .values({
      code: 'GRN-API',
      codeHash: 'h-grn-api',
      displayName: 'Granularity API',
      type: 'billable',
      regionId,
      costOwningUnitId: orgUnitId,
    })
    .returning()
  projectId = proj!.id

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-dev-g',
    teammateId: devId,
    projectCodeHash: 'h-grn-api',
    rawProjectCode: 'GRN-API',
    tool: 'claude-code',
    sessionTokenHash: 'tok-gran-' + INSTANCE,
    tsStart: new Date('2026-06-01T09:00:00Z'),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)

  const baseRow = {
    instanceId: INSTANCE,
    claudeSessionId: CONV,
    teammateId: devId,
    projectId,
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
    tool: 'claude-code',
    rateCardId: rc!.id,
    rateCardVersion: rc!.version,
  }
  const spanA = new Date('2026-06-01T09:10:00Z')
  const spanB = new Date('2026-06-01T09:11:00Z')
  const rows = [
    { model: 'claude-fable-5', tokenType: 'input', tokens: 80_000n, costUsd: '0.240000', q: 'main', ts: spanA, run: 'req_a', tier: 'tier-1', basis: 'estimated' },
    { model: 'claude-fable-5', tokenType: 'output', tokens: 20_000n, costUsd: '0.300000', q: 'main', ts: spanA, run: 'req_a', tier: 'tier-1', basis: 'estimated' },
    { model: 'claude-fable-5', tokenType: 'cache-read', tokens: 1_200_000n, costUsd: '0.360000', q: 'main', ts: spanA, run: 'req_a', tier: 'tier-1', basis: 'estimated' },
    { model: 'claude-fable-5', tokenType: 'cache-write', tokens: 100_000n, costUsd: '0.376000', q: 'main', ts: spanA, run: 'req_a', tier: 'tier-1', basis: 'estimated' },
    { model: 'claude-haiku-4-5', tokenType: 'input', tokens: 5_000n, costUsd: '0.005000', q: 'side_question', ts: spanB, run: 'req_b', tier: 'tier-2', basis: 'telemetry-only' },
    { model: 'claude-haiku-4-5', tokenType: 'output', tokens: 1_000n, costUsd: '0.004000', q: null, ts: spanB, run: 'req_b', tier: 'tier-2', basis: 'telemetry-only' },
  ]
  for (const r of rows) {
    await t.db.insert(schema.attributionRecord).values({
      ...baseRow,
      model: r.model,
      tokenType: r.tokenType,
      tokens: r.tokens,
      costUsd: r.costUsd,
      querySource: r.q,
      fidelityTier: r.tier,
      costBasis: r.basis,
      tsEvent: r.ts,
      sourceRunId: r.run,
    })
  }

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: COPILOT_INSTANCE,
    principalOid: 'oid-other-g',
    teammateId: otherId,
    projectCodeHash: 'h-grn-api',
    rawProjectCode: 'GRN-API',
    tool: 'copilot-cli',
    sessionTokenHash: 'tok-gran-' + COPILOT_INSTANCE,
    tsStart: new Date('2026-06-01T09:00:00Z'),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })
  const copilotSpan = new Date('2026-06-01T10:00:00Z')
  const copilotRows = [
    { tokenType: 'input', tokens: 120_000n, costUsd: '53.540000', creditQty: '5354.000000' },
    { tokenType: 'output', tokens: 8_000n, costUsd: '0.000000', creditQty: '0.000000' },
    { tokenType: 'cache-read', tokens: 900_000n, costUsd: '0.000000', creditQty: '0.000000' },
    { tokenType: 'cache-write', tokens: 40_000n, costUsd: '0.000000', creditQty: '0.000000' },
  ]
  for (const r of copilotRows) {
    await t.db.insert(schema.attributionRecord).values({
      instanceId: COPILOT_INSTANCE,
      claudeSessionId: COPILOT_CONV,
      teammateId: otherId,
      projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'copilot-cli',
      model: 'gpt-5-codex',
      tokenType: r.tokenType,
      tokens: r.tokens,
      costUsd: r.costUsd,
      creditQty: r.creditQty,
      fidelityTier: 'tier-2',
      costBasis: 'telemetry-only',
      tsEvent: copilotSpan,
      sourceRunId: 'req_copilot_a',
    })
  }

  for (const r of copilotRows) {
    await t.db.insert(schema.attributionRecord).values({
      instanceId: COPILOT_INSTANCE,
      claudeSessionId: LEGACY_COPILOT_CONV,
      teammateId: otherId,
      projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'copilot-cli',
      model: 'gpt-5-codex',
      tokenType: r.tokenType,
      tokens: r.tokens,
      costUsd: r.costUsd,
      creditQty: null,
      fidelityTier: 'tier-2',
      costBasis: 'telemetry-only',
      tsEvent: new Date('2026-06-01T11:00:00Z'),
      sourceRunId: 'req_copilot_legacy',
    })
  }

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE_KEYED_INSTANCE,
    principalOid: 'oid-other-g',
    teammateId: otherId,
    projectCodeHash: 'h-grn-api',
    rawProjectCode: 'GRN-API',
    tool: 'claude-code',
    sessionTokenHash: 'tok-gran-' + INSTANCE_KEYED_INSTANCE,
    tsStart: new Date('2026-06-01T09:00:00Z'),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })
  const legacyKeyedRows = [
    { tokenType: 'input', tokens: 1_000n, costUsd: '0.010000', q: 'main' },
    { tokenType: 'output', tokens: 200n, costUsd: '0.020000', q: null },
  ]
  for (const r of legacyKeyedRows) {
    await t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE_KEYED_INSTANCE,
      claudeSessionId: null,
      teammateId: otherId,
      projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'claude-code',
      model: 'claude-sonnet-4-6',
      tokenType: r.tokenType,
      tokens: r.tokens,
      costUsd: r.costUsd,
      querySource: r.q,
      rateCardId: rc!.id,
      rateCardVersion: rc!.version,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date('2026-06-01T12:00:00Z'),
      sourceRunId: 'req_instance_keyed',
    })
  }
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('usage read-model (DB layer)', () => {
  it('breakdown sums re-add EXACTLY to the ledger totals (invariant 2)', async () => {
    const cells = await fetchBreakdownCells(t.db, devId, [CONV])
    const byModel = pivotByModel(cells)
    const byType = pivotByTokenType(cells)

    const [ledger] = await t.client<{ tokens: string; cost: string }[]>`
      SELECT SUM(tokens)::text AS tokens, SUM(cost_usd)::text AS cost
      FROM attribution_record
      WHERE teammate_id = ${devId}::uuid
        AND COALESCE(claude_session_id, instance_id::text) = ${CONV}
    `
    const sumTokens = (xs: { tokens: number }[]) => xs.reduce((a, x) => a + x.tokens, 0)
    expect(sumTokens(byModel)).toBe(Number(ledger!.tokens))
    expect(sumTokens(byType)).toBe(Number(ledger!.tokens))
    const cellCost = cells.reduce((a, c) => a + c.cost_usd, 0)
    expect(cellCost).toBeCloseTo(Number(ledger!.cost), 6)

    expect(byModel[0]!.model).toBe('claude-fable-5')
    const tier2 = cells.reduce((a, c) => a + c.tier2_cost_usd, 0)
    expect(tier2).toBeCloseTo(0.009, 6)
  })

  it('teammate scoping: another teammate gets NO cells for the same conversation id (the [sid] 404 backing)', async () => {
    const cells = await fetchBreakdownCells(t.db, otherId, [CONV])
    expect(cells).toEqual([])
  })

  it('T14: the cell read carries the per-lane pricing fact off the ledger', async () => {
    const credit = await fetchBreakdownCells(t.db, otherId, [COPILOT_CONV])
    expect(credit).toHaveLength(4)
    expect(credit.every((c) => c.lane_priced === false)).toBe(true)
    expect(credit.every((c) => c.tokens > 0)).toBe(true)
    expect(credit.filter((c) => c.cost_usd > 0)).toHaveLength(1)
    expect(credit.reduce((a, c) => a + c.cost_usd, 0)).toBeCloseTo(53.54, 6)

    const token = await fetchBreakdownCells(t.db, devId, [CONV])
    expect(token.every((c) => c.lane_priced === true)).toBe(true)

    expect(pricedPerLane(credit)).toBe(false)
    expect(pricedPerLane(token)).toBe(true)
    const view = sessionLaneView(credit)
    expect(view.by_token_type).toHaveLength(4)
    expect(view.by_token_type.every((r) => r.cost_usd === null)).toBe(true)
    expect(view.by_token_type.every((r) => r.tokens > 0)).toBe(true)
  })

  it('r6-A2: a PRE-0038 Copilot session (credit_qty NULL) still refuses the per-lane claim', async () => {
    const legacy = await fetchBreakdownCells(t.db, otherId, [LEGACY_COPILOT_CONV])
    expect(legacy).toHaveLength(4)
    const [{ nulls }] = await t.client<{ nulls: string }[]>`
      SELECT COUNT(*)::text AS nulls FROM attribution_record
      WHERE claude_session_id = ${LEGACY_COPILOT_CONV} AND credit_qty IS NULL`
    expect(Number(nulls)).toBe(4)

    expect(legacy.every((c) => c.lane_priced === false)).toBe(true)
    expect(pricedPerLane(legacy)).toBe(false)

    const view = sessionLaneView(legacy)
    const money = [...view.by_token_type, ...view.matrix].map((r) => r.cost_usd)
    expect(money).not.toContain('0.00')
    expect(money.every((m) => m === null)).toBe(true)
  })

  it('query-source split keeps the NULL lane separate from main', async () => {
    const split = await fetchQuerySourceSplit(t.db, devId, CONV)
    const lanes = new Map(split.map((s) => [s.query_source, s]))
    expect(lanes.get('main')!.tokens).toBe(1_400_000)
    expect(lanes.get('side_question')!.tokens).toBe(5_000)
    expect(lanes.get(null)!.tokens).toBe(1_000)
  })

  it('F6: an instance-keyed conversation (claude_session_id NULL) answers on its instance id', async () => {
    const cells = await fetchBreakdownCells(t.db, otherId, [INSTANCE_KEYED_INSTANCE])
    expect(cells).toHaveLength(2)
    expect(cells.every((c) => c.conversation_id === INSTANCE_KEYED_INSTANCE)).toBe(true)
    expect(cells.reduce((a, c) => a + c.tokens, 0)).toBe(1_200)

    const split = await fetchQuerySourceSplit(t.db, otherId, INSTANCE_KEYED_INSTANCE)
    const lanes = new Map(split.map((s) => [s.query_source, s]))
    expect(lanes.get('main')!.tokens).toBe(1_000)
    expect(lanes.get(null)!.tokens).toBe(200)
  })

  it('F6: a claude-keyed conversation is NOT reachable by its instance id — the legacy arm is guarded', async () => {
    expect(await fetchBreakdownCells(t.db, otherId, [COPILOT_INSTANCE])).toEqual([])
    expect(await fetchQuerySourceSplit(t.db, otherId, COPILOT_INSTANCE)).toEqual([])
  })
})

describe('endpoint SQL contracts', () => {
  it('[sid] header: span_count counts DISTINCT (ts_event, source_run_id)', async () => {
    const [row] = await t.client<{ record_count: string; span_count: string }[]>`
      SELECT COUNT(*)::text AS record_count,
             COUNT(DISTINCT (ts_event, COALESCE(source_run_id, '')))::text AS span_count
      FROM attribution_record
      WHERE teammate_id = ${devId}::uuid
        AND COALESCE(claude_session_id, instance_id::text) = ${CONV}
    `
    expect(Number(row!.record_count)).toBe(6)
    expect(Number(row!.span_count)).toBe(2)
  })

  it('export (default): token-type FILTER sums + semicolon model list per conversation', async () => {
    const rows = await t.client<Record<string, string>[]>`
      SELECT
        COALESCE(ar.claude_session_id, ar.instance_id::text) AS conversation_id,
        string_agg(DISTINCT ar.model, ';' ORDER BY ar.model) AS models,
        SUM(ar.tokens)::text AS tokens,
        COALESCE(SUM(ar.tokens) FILTER (WHERE ar.token_type = 'input'), 0)::text AS input_tokens,
        COALESCE(SUM(ar.tokens) FILTER (WHERE ar.token_type = 'output'), 0)::text AS output_tokens,
        COALESCE(SUM(ar.tokens) FILTER (WHERE ar.token_type = 'cache-read'), 0)::text AS cache_read_tokens,
        COALESCE(SUM(ar.tokens) FILTER (WHERE ar.token_type = 'cache-write'), 0)::text AS cache_write_tokens
      FROM attribution_record ar
      WHERE ar.teammate_id = ${devId}::uuid
      GROUP BY COALESCE(ar.claude_session_id, ar.instance_id::text)
    `
    expect(rows).toHaveLength(1)
    const r = rows[0]!
    expect(r.models).toBe('claude-fable-5;claude-haiku-4-5')
    expect(Number(r.input_tokens)).toBe(85_000)
    expect(Number(r.output_tokens)).toBe(21_000)
    expect(Number(r.cache_read_tokens)).toBe(1_200_000)
    expect(Number(r.cache_write_tokens)).toBe(100_000)
    expect(
      Number(r.input_tokens) + Number(r.output_tokens) +
        Number(r.cache_read_tokens) + Number(r.cache_write_tokens),
    ).toBe(Number(r.tokens))
  })

  it('export (granularity=model): one row per conversation × model', async () => {
    const rows = await t.client<Record<string, string>[]>`
      SELECT
        COALESCE(ar.claude_session_id, ar.instance_id::text) AS conversation_id,
        ar.model,
        SUM(ar.tokens)::text AS tokens
      FROM attribution_record ar
      WHERE ar.teammate_id = ${devId}::uuid
      GROUP BY COALESCE(ar.claude_session_id, ar.instance_id::text), ar.model
      ORDER BY ar.model
    `
    expect(rows).toHaveLength(2)
    expect(rows[0]!.model).toBe('claude-fable-5')
    expect(Number(rows[0]!.tokens)).toBe(1_400_000)
    expect(rows[1]!.model).toBe('claude-haiku-4-5')
    expect(Number(rows[1]!.tokens)).toBe(6_000)
  })

  it("finance attribution_pct: 'estimated' vocabulary yields the real estimated share (was constant 0)", async () => {
    const rows = await t.client<{ cou_id: string; attribution_pct: string }[]>`
      SELECT cost_owning_unit_id::text AS cou_id,
             (CASE WHEN SUM(cost_usd) > 0
               THEN SUM(CASE WHEN cost_basis = 'estimated' THEN cost_usd ELSE 0 END) / SUM(cost_usd)
               ELSE 0 END)::text AS attribution_pct
      FROM attribution_record
      WHERE cost_basis <> 'telemetry-only'
        AND cost_owning_unit_id IS NOT NULL
        AND teammate_id = ${devId}::uuid
      GROUP BY cost_owning_unit_id
    `
    expect(rows).toHaveLength(1)
    expect(Number(rows[0]!.attribution_pct)).toBeCloseTo(1, 6)
  })
})
