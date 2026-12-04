// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { corroboratedOtelDaily } from '../../../server/usage/corroborated-otel'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let instanceId = ''
let projectId = ''

const WINDOW = { startDate: '2026-06-01', endDate: '2026-06-30' }
const GH_SOURCE = 'copilot-consumption:model-split-ent'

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
  model: string,
  costUsd: string,
  opts: { lane?: Lane; tokens?: number } = {},
): Promise<void> {
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    claudeSessionId: `sess-${randomUUID().slice(0, 8)}`,
    teammateId,
    regionId,
    orgUnitId,
    tool: 'claude-code',
    model,
    tokenType: 'output',
    tokens: BigInt(opts.tokens ?? 0),
    costUsd,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(`${day}T12:00:00.000Z`),
    sourceRunId: randomUUID(),
    billingLane: opts.lane ?? 'provider-billed',
  })
}

async function factCost(
  day: string,
  model: string | null,
  costUsd: string,
  opts: { provider?: string; source?: string; tool?: string; costType?: string } = {},
): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd)
    VALUES (${opts.source ?? 'anthropic-analytics-api:model-split'}, ${opts.provider ?? 'anthropic'},
            ${teammateId}::uuid, ${day}::date, ${opts.tool ?? 'claude-code'}, ${model},
            ${opts.costType ?? 'tokens'}, ${costUsd})`
}

async function factTokens(
  day: string,
  model: string,
  inputTokens: number,
  outputTokens: number,
  opts: { provider?: string; source?: string; tool?: string; requests?: number } = {},
): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type,
                                     input_tokens, output_tokens, requests)
    VALUES (${opts.source ?? 'anthropic-analytics-api:model-split'}, ${opts.provider ?? 'anthropic'},
            ${teammateId}::uuid, ${day}::date, ${opts.tool ?? 'claude-code'}, ${model}, NULL,
            ${inputTokens}, ${outputTokens}, ${opts.requests ?? null})`
}

async function copilotDay(day: string, usd: string, credits: number): Promise<void> {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId,
    provider: 'github',
    enterpriseRef: 'model-split-ent',
    periodDate: day,
    category: 'copilot_interactive',
    scope: 'teammate',
    regionId,
    orgUnitId,
    actualQty: String(credits),
    actualUnitType: 'ai-credits',
    actualUsd: usd,
    otelAttributedUsd: '0',
    deltaUsd: usd,
    spendClass: 'indicative',
    disposition: 'untagged',
    status: 'applied',
  })
}

async function children(day: string, tool = 'claude-code'): Promise<Array<{ model: string; cost: number; tokens: number }>> {
  const rows = await t.client<{ model: string; cost_usd: string; tokens: string }[]>`
    SELECT m.model, m.cost_usd::text AS cost_usd, m.tokens::text AS tokens
      FROM unaccounted_usage u
      JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = u.id
     WHERE u.teammate_id = ${teammateId}::uuid AND u.day = ${day}::date AND u.tool = ${tool}
     ORDER BY m.model`
  return rows.map((r) => ({ model: r.model, cost: Number(r.cost_usd), tokens: Number(r.tokens) }))
}

async function parent(
  day: string,
  tool = 'claude-code',
): Promise<{ id: string; cost: number; tokens: number; reason: string | null; project_id: string | null } | null> {
  const [row] = await t.client<
    { id: string; cost_usd: string; tokens: string; model_gap_reason: string | null; project_id: string | null }[]
  >`
    SELECT id::text AS id, cost_usd::text AS cost_usd, tokens::text AS tokens, model_gap_reason,
           project_id::text AS project_id
      FROM unaccounted_usage
     WHERE teammate_id = ${teammateId}::uuid AND day = ${day}::date AND tool = ${tool}`
  if (!row) return null
  return {
    id: row.id,
    cost: Number(row.cost_usd),
    tokens: Number(row.tokens),
    reason: row.model_gap_reason,
    project_id: row.project_id,
  }
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ms', displayName: 'MS' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ms', code: 'ms-bu', displayName: 'MS BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ms', email: 'ms@example.com', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'MS-P', codeHash: 'h-ms-p', displayName: 'MS Project', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = p!.id
  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: 'oid-ms',
    teammateId,
    projectCodeHash: 'h-ms',
    rawProjectCode: 'MS',
    tool: 'claude-code',
    tsStart: new Date('2026-06-01T00:00:00.000Z'),
    regionId,
    orgUnitId,
  })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM provider_usage_fact WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM reconciliation_record WHERE teammate_id = ${teammateId}::uuid`
})


async function rowVersions(table: string): Promise<string[]> {
  const rows = await t.client.unsafe<{ v: string }[]>(
    `SELECT ctid::text || ':' || xmin::text AS v FROM ${table} ORDER BY 1`,
  )
  return rows.map((r) => r.v)
}

describe('issue 672 — the per-model rows are applied as a difference', () => {
  const seed = async () => {
    await bill('2026-06-10', '30.000000')
    await factCost('2026-06-10', 'claude-fable-5', '18.000000')
    await factCost('2026-06-10', 'claude-haiku-4-5', '12.000000')
    await otel('2026-06-10', 'claude-fable-5', '5.000000')
    await otel('2026-06-10', 'claude-haiku-4-5', '3.000000')
  }
  const parentStamp = async () => {
    const [r] = await t.client<{ v: string }[]>`
      SELECT computed_at::text AS v FROM unaccounted_usage
       WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-10'::date AND tool = 'claude-code'`
    return r!.v
  }

  it('a second run with no new data rewrites neither the parent nor a child', async () => {
    await seed()
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const parents = await rowVersions('unaccounted_usage')
    const kids = await rowVersions('unaccounted_usage_model')
    expect(kids).toHaveLength(2)
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await rowVersions('unaccounted_usage')).toEqual(parents)
    expect(await rowVersions('unaccounted_usage_model')).toEqual(kids)
  })

  it('money moving between models changes the children and STAMPS the unchanged parent', async () => {
    await seed()
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-10')).toEqual([
      { model: 'claude-fable-5', cost: 13, tokens: 0 },
      { model: 'claude-haiku-4-5', cost: 9, tokens: 0 },
    ])
    const before = await parentStamp()
    await t.client`
      UPDATE provider_usage_fact SET cost_usd = CASE model WHEN 'claude-fable-5' THEN 12 ELSE 18 END
       WHERE teammate_id = ${teammateId}::uuid AND date = '2026-06-10'::date`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect((await parent('2026-06-10'))!.cost).toBe(22)
    expect(await children('2026-06-10')).toEqual([
      { model: 'claude-fable-5', cost: 7, tokens: 0 },
      { model: 'claude-haiku-4-5', cost: 15, tokens: 0 },
    ])
    expect(await parentStamp()).not.toBe(before)
  })

  it('a model the provider stops reporting loses its row, and the others are left alone', async () => {
    await seed()
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const fable = async () => {
      const [r] = await t.client<{ v: string }[]>`
        SELECT m.ctid::text || ':' || m.xmin::text AS v FROM unaccounted_usage_model m
         WHERE m.model = 'claude-fable-5'`
      return r!.v
    }
    const untouched = await fable()
    await t.client`DELETE FROM provider_usage_fact
      WHERE teammate_id = ${teammateId}::uuid AND model = 'claude-haiku-4-5'`
    await t.client`UPDATE actual_spend SET cost_usd = 18
      WHERE teammate_id = ${teammateId}::uuid AND date = '2026-06-10'::date`
    await t.client`DELETE FROM attribution_record
      WHERE teammate_id = ${teammateId}::uuid AND model = 'claude-haiku-4-5'`
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-10')).toEqual([{ model: 'claude-fable-5', cost: 13, tokens: 0 }])
    expect(await fable()).toBe(untouched)
  })
})

describe('unaccounted_usage_model — the per-model residual children (design D1-D3)', () => {
  it('design test 1 — conservation, money: Σ children = parent.cost_usd exactly at 6dp, and reason is NULL', async () => {
    await bill('2026-06-10', '30.000000')
    await factCost('2026-06-10', 'claude-fable-5', '18.000000')
    await factCost('2026-06-10', 'claude-haiku-4-5', '12.000000')
    await otel('2026-06-10', 'claude-fable-5', '5.000000')
    await otel('2026-06-10', 'claude-haiku-4-5', '3.000000')

    await reconcileUnaccountedUsage(t.db, WINDOW)

    const p = await parent('2026-06-10')
    expect(p!.cost).toBe(22)
    expect(p!.reason).toBeNull()
    const rows = await children('2026-06-10')
    expect(rows.reduce((a, r) => a + r.cost, 0)).toBe(p!.cost)
    const [foot] = await t.client<{ ok: boolean }[]>`
      SELECT SUM(m.cost_usd) = u.cost_usd AS ok
        FROM unaccounted_usage u JOIN unaccounted_usage_model m ON m.unaccounted_usage_id = u.id
       WHERE u.teammate_id = ${teammateId}::uuid AND u.day = '2026-06-10'::date AND u.tool = 'claude-code'
       GROUP BY u.id, u.cost_usd`
    expect(foot!.ok).toBe(true)
  })

  it('design test 2 — conservation, tokens: from the TOKEN lane, integer; a cost-proportion reuse must fail it', async () => {
    await bill('2026-06-11', '30.000000', 10_000)
    await factCost('2026-06-11', 'claude-fable-5', '18.000000')
    await factCost('2026-06-11', 'claude-haiku-4-5', '12.000000')
    await factTokens('2026-06-11', 'claude-fable-5', 800, 200)
    await factTokens('2026-06-11', 'claude-haiku-4-5', 8_000, 1_000)
    await otel('2026-06-11', 'claude-fable-5', '5.000000', { tokens: 100 })
    await otel('2026-06-11', 'claude-haiku-4-5', '3.000000', { tokens: 400 })

    await reconcileUnaccountedUsage(t.db, WINDOW)

    const p = await parent('2026-06-11')
    expect(p!.tokens).toBe(9_500)
    const rows = await children('2026-06-11')
    expect(rows).toEqual([
      { model: 'claude-fable-5', cost: 13, tokens: 900 },
      { model: 'claude-haiku-4-5', cost: 9, tokens: 8_600 },
    ])
    expect(rows.reduce((a, r) => a + r.tokens, 0)).toBe(p!.tokens)
  })

  it('design test 3 — pure subtraction: every child equals api_m − otel_m exactly (rescale provably a no-op)', async () => {
    await bill('2026-06-12', '20.004463')
    await factCost('2026-06-12', 'claude-fable-5', '10.104060')
    await factCost('2026-06-12', 'claude-opus-5', '7.000003')
    await factCost('2026-06-12', 'claude-haiku-4-5', '2.900400')
    await otel('2026-06-12', 'claude-fable-5', '0.104060')
    await otel('2026-06-12', 'claude-opus-5', '3.000003')

    await reconcileUnaccountedUsage(t.db, WINDOW)

    expect(await children('2026-06-12')).toEqual([
      { model: 'claude-fable-5', cost: 10, tokens: 0 },
      { model: 'claude-haiku-4-5', cost: 2.9004, tokens: 0 },
      { model: 'claude-opus-5', cost: 4, tokens: 0 },
    ])
  })

  it('design test 4 — drift: otel_m > api_m floors to 0, the DESCENDING cap truncates the tail, Σ = parent, deterministic', async () => {
    await bill('2026-06-13', '28.000000')
    await factCost('2026-06-13', 'claude-fable-5', '2.000000')
    await factCost('2026-06-13', 'claude-sonnet-5', '20.000000')
    await factCost('2026-06-13', 'claude-haiku-4-5', '6.000000')
    await otel('2026-06-13', 'claude-fable-5', '5.000000')
    await otel('2026-06-13', 'claude-sonnet-5', '4.000000')
    await otel('2026-06-13', 'claude-haiku-4-5', '1.000000')

    await reconcileUnaccountedUsage(t.db, WINDOW)
    const first = await children('2026-06-13')
    expect(first).toEqual([
      { model: 'claude-haiku-4-5', cost: 2, tokens: 0 },
      { model: 'claude-sonnet-5', cost: 16, tokens: 0 },
    ])
    const p = await parent('2026-06-13')
    expect(first.reduce((a, r) => a + r.cost, 0)).toBe(p!.cost)
    for (const r of first) expect(r.cost).toBeGreaterThanOrEqual(0)
    expect(first.find((r) => r.model === 'claude-fable-5')).toBeUndefined()
    expect(first.find((r) => r.model === 'claude-sonnet-5')!.cost).toBeLessThanOrEqual(16)
    expect(first.find((r) => r.model === 'claude-haiku-4-5')!.cost).toBeLessThanOrEqual(5)
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-13')).toEqual(first)
  })

  it('design test 4b — cap ties break by model name ASC, deterministically', async () => {
    await bill('2026-06-14', '22.000000')
    await factCost('2026-06-14', 'claude-haiku-4-5', '10.000000')
    await factCost('2026-06-14', 'claude-opus-5', '10.000000')
    await factCost('2026-06-14', 'claude-fable-5', '2.000000')
    await otel('2026-06-14', 'claude-fable-5', '8.000000')

    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-14')).toEqual([
      { model: 'claude-haiku-4-5', cost: 10, tokens: 0 },
      { model: 'claude-opus-5', cost: 4, tokens: 0 },
    ])
  })

  it('design test 5 — no facts vs github-only money: zero children, and the two absences carry DISTINCT reasons', async () => {
    await bill('2026-06-15', '20.000000')
    await otel('2026-06-15', 'claude-fable-5', '5.000000')
    await copilotDay('2026-06-15', '8.000000', 200)
    await factCost('2026-06-15', null, '8.000000', {
      provider: 'github',
      source: GH_SOURCE,
      tool: 'copilot-cli',
      costType: 'ai-credits',
    })
    await factTokens('2026-06-15', 'gpt-5', 0, 0, { provider: 'github', source: GH_SOURCE, tool: 'copilot-cli', requests: 12 })

    await reconcileUnaccountedUsage(t.db, WINDOW)

    const code = await parent('2026-06-15', 'claude-code')
    expect(code!.cost).toBe(15)
    expect(code!.reason).toBe('awaiting-provider-detail')
    expect(await children('2026-06-15', 'claude-code')).toEqual([])

    const cli = await parent('2026-06-15', 'copilot-cli')
    expect(cli!.cost).toBe(8)
    expect(cli!.reason).toBe('provider-day-grain')
    expect(await children('2026-06-15', 'copilot-cli')).toEqual([])
  })

  it('design test 16 (r1-H1) — mixed billing lanes in ONE key: per-model OTel cells sum EXACTLY to the tool cell', async () => {
    const day = '2026-06-16'
    await otel(day, 'claude-fable-5', '4.000000', { lane: 'unknown', tokens: 100 })
    await otel(day, 'claude-fable-5', '1.000000', { lane: 'unknown', tokens: 50 })
    await otel(day, 'claude-haiku-4-5', '3.000000', { lane: 'self-billed', tokens: 300 })

    const bounds = {
      startExpr: sql`${day}::date::timestamptz`,
      endExpr: sql`(${day}::date + 1)::timestamptz`,
      extra: sql`AND ar.teammate_id = ${teammateId}::uuid`,
      withTool: true,
      withTokens: true,
    }
    const toolCells = await t.db.execute<{ otel_usd: string; otel_tokens: string }>(
      sql`SELECT otel_usd::text AS otel_usd, otel_tokens::text AS otel_tokens FROM (${corroboratedOtelDaily(bounds)}) q`,
    )
    const modelCells = await t.db.execute<{ model: string; otel_usd: string; otel_tokens: string }>(
      sql`SELECT model, otel_usd::text AS otel_usd, otel_tokens::text AS otel_tokens
          FROM (${corroboratedOtelDaily({ ...bounds, withModel: true })}) q ORDER BY model`,
    )
    expect(toolCells).toHaveLength(1)
    expect(modelCells).toHaveLength(2)
    expect(Number(toolCells[0]!.otel_usd)).toBe(8)
    expect(modelCells.map((r) => [r.model, Number(r.otel_usd)])).toEqual([
      ['claude-fable-5', 5],
      ['claude-haiku-4-5', 3],
    ])
    expect(modelCells.reduce((a, r) => a + Number(r.otel_usd), 0)).toBe(Number(toolCells[0]!.otel_usd))
    expect(modelCells.reduce((a, r) => a + Number(r.otel_tokens), 0)).toBe(Number(toolCells[0]!.otel_tokens))

    await bill(day, '10.000000')
    await factCost(day, 'claude-fable-5', '6.000000')
    await factCost(day, 'claude-haiku-4-5', '4.000000')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const p = await parent(day)
    expect(p!.cost).toBe(2)
    expect(await children(day)).toEqual([
      { model: 'claude-fable-5', cost: 1, tokens: 0 },
      { model: 'claude-haiku-4-5', cost: 1, tokens: 0 },
    ])
  })

  it('design test 17 (r1-M1) — a decided orphan is zeroed AND its children are deleted in the same transaction', async () => {
    await bill('2026-06-17', '25.000000')
    await factCost('2026-06-17', 'claude-fable-5', '15.000000')
    await factCost('2026-06-17', 'claude-haiku-4-5', '10.000000')
    await otel('2026-06-17', 'claude-fable-5', '5.000000')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect((await children('2026-06-17')).length).toBeGreaterThan(0)

    await t.client`
      UPDATE unaccounted_usage SET project_id = ${projectId}::uuid, tagged_at = now(), tagged_by = ${teammateId}::uuid
      WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-17'`
    await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid AND date = '2026-06-17'`

    await reconcileUnaccountedUsage(t.db, WINDOW)

    const p = await parent('2026-06-17')
    expect(p).not.toBeNull()
    expect(p!.project_id).toBe(projectId)
    expect(p!.cost).toBe(0)
    expect(p!.tokens).toBe(0)
    expect(await children('2026-06-17')).toEqual([])
  })

  it('undecided orphan: the parent DELETE cascades through the 0123 FK — no orphaned children survive', async () => {
    await bill('2026-06-18', '12.000000')
    await factCost('2026-06-18', 'claude-fable-5', '12.000000')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const p = await parent('2026-06-18')
    expect((await children('2026-06-18')).length).toBeGreaterThan(0)

    await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid AND date = '2026-06-18'`
    await reconcileUnaccountedUsage(t.db, WINDOW)

    expect(await parent('2026-06-18')).toBeNull()
    const [orphans] = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM unaccounted_usage_model WHERE unaccounted_usage_id = ${p!.id}::uuid`
    expect(Number(orphans!.n)).toBe(0)
  })

  it('multi-source facts aggregate per model — neither dropped nor doubled (05 test 5 survives)', async () => {
    await bill('2026-06-19', '40.000000')
    await factCost('2026-06-19', 'claude-fable-5', '25.000000', { source: 'anthropic-analytics-api:org-a' })
    await factCost('2026-06-19', 'claude-fable-5', '5.000000', { source: 'anthropic-analytics-api:org-b' })
    await factCost('2026-06-19', 'claude-haiku-4-5', '10.000000', { source: 'anthropic-analytics-api:org-a' })
    await otel('2026-06-19', 'claude-fable-5', '6.000000')

    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-19')).toEqual([
      { model: 'claude-fable-5', cost: 24, tokens: 0 },
      { model: 'claude-haiku-4-5', cost: 10, tokens: 0 },
    ])
  })

  it('children are replaced WHOLESALE on recompute — late OTel shrinks a model cell instead of stacking a second row', async () => {
    await bill('2026-06-20', '30.000000')
    await factCost('2026-06-20', 'claude-fable-5', '30.000000')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-20')).toEqual([{ model: 'claude-fable-5', cost: 30, tokens: 0 }])

    await otel('2026-06-20', 'claude-fable-5', '10.000000')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(await children('2026-06-20')).toEqual([{ model: 'claude-fable-5', cost: 20, tokens: 0 }])
  })
})
