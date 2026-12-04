// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { fetchProviderDayDetail } from '../../../server/usage/provider-day-detail'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let otherTeammateId = ''

const DAY = '2026-07-15'
const CLAUDE = 'claude-code'
const COPILOT = 'copilot-cli'
const SRC_A = 'anthropic-analytics-api:org-a'
const SRC_B = 'anthropic-analytics-api:org-b'
const SRC_GH = 'copilot-consumption:ent-1'

async function mkFill(opts: {
  tool?: string
  costUsd?: string
  tokens?: number
  teammate?: string
}): Promise<string> {
  const [r] = await t.db
    .insert(schema.unaccountedUsage)
    .values({
      teammateId: opts.teammate ?? teammateId,
      regionId,
      orgUnitId,
      day: DAY,
      tool: opts.tool ?? CLAUDE,
      costUsd: opts.costUsd ?? '20.000000',
      tokens: BigInt(opts.tokens ?? 0),
      source: 'api-reconciled',
    })
    .returning({ id: schema.unaccountedUsage.id })
  return r!.id
}

async function costFact(o: {
  source?: string
  provider?: string
  tool?: string
  model: string | null
  costUsd: string
  costType?: string
}): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, dimension_source)
    VALUES (${o.source ?? SRC_A}, ${o.provider ?? 'anthropic'}, ${teammateId}::uuid,
            ${DAY}::date, ${o.tool ?? CLAUDE}, ${o.model}, ${o.costType ?? 'tokens'},
            ${o.costUsd}::numeric, 'ingest-snapshot')`
}

async function tokenFact(o: {
  source?: string
  provider?: string
  tool?: string
  model: string | null
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  requests?: number
  webSearches?: number | null
}): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type,
       input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
       requests, web_search_requests, dimension_source)
    VALUES (${o.source ?? SRC_A}, ${o.provider ?? 'anthropic'}, ${teammateId}::uuid,
            ${DAY}::date, ${o.tool ?? CLAUDE}, ${o.model}, NULL,
            ${o.input ?? 0}, ${o.output ?? 0}, ${o.cacheRead ?? 0}, ${o.cacheWrite ?? 0},
            ${o.requests ?? 0}, ${o.webSearches ?? null}, 'ingest-snapshot')`
}

async function githubModelFact(o: { model: string; requests: number; tool?: string }): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type, requests, dimension_source)
    VALUES (${SRC_GH}, 'github', ${teammateId}::uuid, ${DAY}::date, ${o.tool ?? COPILOT},
            ${o.model}, NULL, ${o.requests}, 'ingest-snapshot')`
}
async function githubCliTokenFact(o: { input: number; output: number; tool?: string }): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type,
       input_tokens, output_tokens, dimension_source)
    VALUES (${SRC_GH}, 'github', ${teammateId}::uuid, ${DAY}::date, ${o.tool ?? COPILOT},
            NULL, NULL, ${o.input}, ${o.output}, 'ingest-snapshot')`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'pd', displayName: 'PD' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'pd', code: 'pd-bu', displayName: 'PD', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-pd', email: 'pd@x.test', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  const [tm2] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-pd2', email: 'pd2@x.test', regionId, orgUnitId })
    .returning()
  otherTeammateId = tm2!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM provider_usage_fact`
  await t.client`DELETE FROM unaccounted_usage`
})

describe('provider-day detail — observed rows', () => {
  it('reports the provider’s own per-model cost for the key', async () => {
    const id = await mkFill({ costUsd: '30.000000' })
    await costFact({ model: 'claude-opus-4', costUsd: '20.000000' })
    await costFact({ model: 'claude-sonnet-4', costUsd: '10.000000' })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d).not.toBeNull()
    expect(d!.detail_state).toBe('observed')
    expect(d!.provider_cost_usd).toBe('30.00')
    expect(d!.by_model.map((m) => [m.model, m.cost_usd])).toEqual([
      ['claude-opus-4', '20.00'],
      ['claude-sonnet-4', '10.00'],
    ])
    expect(d!.by_model.filter((m) => m.model !== null).length).toBe(2)
    expect(d!.by_model.every((m) => m.null_model_reason === null)).toBe(true)
  })

  it('takes per-model tokens from the token rows, never from the cost proportion', async () => {
    const id = await mkFill({ costUsd: '100.000000' })
    await costFact({ model: 'claude-opus-4', costUsd: '90.000000' })
    await costFact({ model: 'claude-sonnet-4', costUsd: '10.000000' })
    await tokenFact({ model: 'claude-opus-4', input: 6_000, output: 4_000 })
    await tokenFact({ model: 'claude-sonnet-4', input: 60_000, output: 30_000 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    const byModel = Object.fromEntries(d!.by_model.map((m) => [m.model, m]))
    expect(byModel['claude-opus-4']!.cost_usd).toBe('90.00')
    expect(byModel['claude-opus-4']!.tokens).toBe(10_000)
    expect(byModel['claude-sonnet-4']!.cost_usd).toBe('10.00')
    expect(byModel['claude-sonnet-4']!.tokens).toBe(90_000)
    expect(d!.tokens).toBe(100_000)
  })

  it('reports an unpriced model as unknown cost, never $0.00', async () => {
    const id = await mkFill({ costUsd: '40.000000' })
    await costFact({ model: 'claude-opus-4', costUsd: '40.000000' })
    await tokenFact({ model: 'claude-sonnet-4', input: 60_000, output: 30_000 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    const byModel = Object.fromEntries(d!.by_model.map((m) => [m.model, m]))
    expect(byModel['claude-opus-4']!.cost_usd).toBe('40.00')
    expect(byModel['claude-sonnet-4']!.cost_usd).toBeNull()
    expect(byModel['claude-sonnet-4']!.tokens).toBe(90_000)
  })

  it('reports the four observed token lanes, cache included, and no lane cost', async () => {
    const id = await mkFill({})
    await tokenFact({ model: 'claude-opus-4', input: 100, output: 200, cacheRead: 300, cacheWrite: 400 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d!.by_token_type).toEqual([
      { token_type: 'input', tokens: 100 },
      { token_type: 'output', tokens: 200 },
      { token_type: 'cache-read', tokens: 300 },
      { token_type: 'cache-write', tokens: 400 },
    ])
    for (const lane of d!.by_token_type) expect(Object.keys(lane).sort()).toEqual(['token_type', 'tokens'])
  })

  it('keeps "the provider did not carry web searches" distinct from "it reported zero"', async () => {
    const idNone = await mkFill({})
    await tokenFact({ model: 'claude-opus-4', input: 10, webSearches: null })
    const none = await fetchProviderDayDetail(t.db, teammateId, idNone)
    expect(none!.web_search_requests).toBeNull()

    await t.client`DELETE FROM provider_usage_fact`
    await tokenFact({ model: 'claude-opus-4', input: 10, webSearches: 0 })
    const zero = await fetchProviderDayDetail(t.db, teammateId, idNone)
    expect(zero!.web_search_requests).toBe(0)

    await t.client`DELETE FROM provider_usage_fact`
    await tokenFact({ model: 'claude-opus-4', input: 10, webSearches: 7 })
    const some = await fetchProviderDayDetail(t.db, teammateId, idNone)
    expect(some!.web_search_requests).toBe(7)
  })
})

describe('provider-day detail — Copilot model rows carry their requests', () => {
  it('hands each model to the drawer with its requests; unmeasured tokens/cost stay null', async () => {
    const id = await mkFill({ tool: COPILOT, costUsd: '31.900000', tokens: 52_760_000 })
    await costFact({
      source: SRC_GH, provider: 'github', tool: COPILOT,
      model: null, costType: 'ai-credits', costUsd: '31.900000',
    })
    await githubCliTokenFact({ input: 50_000_000, output: 2_760_000 })
    await githubModelFact({ model: 'haiku', requests: 41 })
    await githubModelFact({ model: 'gpt-5.6-sol', requests: 7 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d!.by_model.length).toBe(3)

    const byModel = Object.fromEntries(d!.by_model.map((m) => [m.model ?? 'DAY_GRAIN', m]))
    expect(byModel['haiku']!.requests).toBe(41)
    expect(byModel['gpt-5.6-sol']!.requests).toBe(7)
    expect(byModel['haiku']!.tokens).toBeNull()
    expect(byModel['haiku']!.cost_usd).toBeNull()
    expect(byModel['gpt-5.6-sol']!.tokens).toBeNull()
    expect(byModel['gpt-5.6-sol']!.cost_usd).toBeNull()

    expect(byModel['DAY_GRAIN']!.cost_usd).toBe('31.90')
    expect(byModel['DAY_GRAIN']!.tokens).toBe(52_760_000)
    expect(byModel['DAY_GRAIN']!.requests).toBeNull()
    expect(byModel['DAY_GRAIN']!.null_model_reason).toBe('provider-reports-day-grain')

    expect(d!.requests).toBe(48)
    expect(d!.tokens).toBe(52_760_000)
    expect(d!.provider_cost_usd).toBe('31.90')
  })
})

describe('provider-day detail — the zero-fact-row case', () => {
  it('renders the whole residual in a disclosed bucket — never null, never $0', async () => {
    const id = await mkFill({ costUsd: '42.500000', tokens: 1_234 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d!.detail_state).toBe('awaiting-provider-detail')
    expect(d!.by_model).toEqual([
      {
        model: null,
        cost_usd: '42.50',
        tokens: 1_234,
        requests: null,
        null_model_reason: 'awaiting-provider-detail',
      },
    ])
    expect(d!.by_model[0]!.cost_usd).not.toBe('0.00')
    expect(d!.unallocated_cost_usd).toBe('42.50')
    expect(d!.provider_cost_usd).toBeNull()
    expect(d!.source_count).toBe(0)
  })

  it('is distinguishable from Copilot’s structural day-grain bucket', async () => {
    const transientId = await mkFill({ costUsd: '5.000000' })
    const transient = await fetchProviderDayDetail(t.db, teammateId, transientId)

    const structuralId = await mkFill({ tool: COPILOT, costUsd: '9.000000' })
    await costFact({
      source: SRC_GH,
      provider: 'github',
      tool: COPILOT,
      model: null,
      costType: 'ai-credits',
      costUsd: '9.000000',
    })
    const structural = await fetchProviderDayDetail(t.db, teammateId, structuralId)

    expect(transient!.by_model[0]!.null_model_reason).toBe('awaiting-provider-detail')
    expect(structural!.by_model[0]!.null_model_reason).toBe('provider-reports-day-grain')
    expect(structural!.by_model[0]!.null_model_reason).not.toBe(
      transient!.by_model[0]!.null_model_reason,
    )
    expect(structural!.detail_state).toBe('observed')
  })

  it('never splits Copilot day-grain money across its model rows', async () => {
    const id = await mkFill({ tool: COPILOT, costUsd: '9.000000' })
    await costFact({
      source: SRC_GH, provider: 'github', tool: COPILOT,
      model: null, costType: 'ai-credits', costUsd: '9.000000',
    })
    await tokenFact({ source: SRC_GH, provider: 'github', tool: COPILOT, model: 'gpt-5', requests: 12 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    const bucket = d!.by_model.find((m) => m.model === null)!
    const gpt = d!.by_model.find((m) => m.model === 'gpt-5')!
    expect(bucket.cost_usd).toBe('9.00')
    expect(gpt.cost_usd).toBeNull()
    expect(gpt.requests).toBe(12)
    expect(d!.requests).toBe(12)
  })
})

describe('provider-day detail — the join spans source', () => {
  it('aggregates a multi-org teammate-day across sources — neither dropped nor doubled', async () => {
    const id = await mkFill({ costUsd: '25.000000' })
    await costFact({ source: SRC_A, model: 'claude-opus-4', costUsd: '15.000000' })
    await costFact({ source: SRC_B, model: 'claude-sonnet-4', costUsd: '10.000000' })
    await tokenFact({ source: SRC_A, model: 'claude-opus-4', input: 1_000, requests: 3 })
    await tokenFact({ source: SRC_B, model: 'claude-sonnet-4', input: 2_000, requests: 4 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d!.source_count).toBe(2)
    expect(d!.provider_cost_usd).toBe('25.00')
    expect(d!.by_model.map((m) => m.model)).toEqual(['claude-opus-4', 'claude-sonnet-4'])
    expect(d!.tokens).toBe(3_000)
    expect(d!.requests).toBe(7)
  })

  it('sums one model seen in two orgs into a single row', async () => {
    const id = await mkFill({ costUsd: '12.000000' })
    await costFact({ source: SRC_A, model: 'claude-opus-4', costUsd: '7.000000' })
    await costFact({ source: SRC_B, model: 'claude-opus-4', costUsd: '5.000000' })
    await tokenFact({ source: SRC_A, model: 'claude-opus-4', input: 1_000, requests: 3 })
    await tokenFact({ source: SRC_B, model: 'claude-opus-4', input: 2_000, requests: 4 })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d!.by_model.length).toBe(1)
    expect(d!.by_model[0]!.cost_usd).toBe('12.00')
    expect(d!.by_model[0]!.tokens).toBe(3_000)
    expect(d!.by_model[0]!.requests).toBe(7)
    expect(d!.source_count).toBe(2)
  })
})

describe('provider-day detail — one statement, one grain, one owner', () => {
  it('issues exactly one database round trip', async () => {
    const id = await mkFill({ costUsd: '11.000000' })
    await costFact({ model: 'claude-opus-4', costUsd: '11.000000' })

    let calls = 0
    const counting = new Proxy(t.db, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return (...args: unknown[]) => {
            calls += 1
            return (target.execute as (...a: unknown[]) => unknown)(...args)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as typeof t.db

    const d = await fetchProviderDayDetail(counting, teammateId, id)

    expect(calls).toBe(1)
    expect(d!.by_model.length).toBe(1)
    expect(d!.provider_cost_usd).toBe('11.00')
  })

  it('keeps one taggable row per (teammate, day, tool)', async () => {
    await mkFill({ costUsd: '1.000000' })
    await expect(mkFill({ costUsd: '2.000000' })).rejects.toThrow()
    await expect(mkFill({ tool: COPILOT, costUsd: '3.000000' })).resolves.toBeTruthy()
  })

  it('does not resolve another teammate’s record', async () => {
    const foreign = await mkFill({ teammate: otherTeammateId, costUsd: '99.000000' })
    expect(await fetchProviderDayDetail(t.db, teammateId, foreign)).toBeNull()
    expect(await fetchProviderDayDetail(t.db, otherTeammateId, foreign)).not.toBeNull()
  })

  it('ships the index its predicate needs', async () => {
    const rows = await t.client<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
       WHERE tablename = 'provider_usage_fact'
         AND indexname = 'provider_usage_fact_teammate_date_tool_idx'`
    expect(rows.length).toBe(1)
    expect(rows[0]!.indexdef).toContain('teammate_id')
    expect(rows[0]!.indexdef).toContain('date')
    expect(rows[0]!.indexdef).toContain('tool')
  })
})

describe('provider-day detail — the two totals are different quantities', () => {
  it('reports the residual and the provider total separately', async () => {
    const id = await mkFill({ costUsd: '20.000000' })
    await costFact({ model: 'claude-opus-4', costUsd: '50.000000' })

    const d = await fetchProviderDayDetail(t.db, teammateId, id)

    expect(d!.unallocated_cost_usd).toBe('20.00')
    expect(d!.provider_cost_usd).toBe('50.00')
    const sum = d!.by_model.reduce((a, m) => a + Number(m.cost_usd), 0)
    expect(sum).toBeCloseTo(50, 2)
  })
})
