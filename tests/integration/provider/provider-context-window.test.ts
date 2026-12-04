// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runEnterpriseAnalyticsPoll, sourceForOrg } from '../../../server/workers/analytics-poller'
import { runProviderTransform } from '../../../server/workers/provider-transform'
import {
  grainKey,
  upsertProviderUsageFact,
  type FactRow,
} from '../../../server/workers/provider-fact'
import type { AnthropicEnterpriseClient } from '../../../server/anthropic/enterprise-client'
import * as schema from '../../../drizzle/schema'

const GOLDEN_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'fixtures',
  'context-window-conservation.golden.json',
)

let t: TestDb
let regionId: string
let orgUnitId: string
let teammateId: string

const EMAIL = 'ctx@provider-context-window.test'
const ORG = 'ctx-org'
const SOURCE = sourceForOrg(ORG)
const DAY = '2026-07-10'
const OLD_DAY = '2026-07-08'

const actor = () => ({ type: 'user_actor', email: EMAIL, deleted: false })

interface BandedUsageRow {
  product: string
  model: string
  context_window: string | null
  in: number
  out: number
  cacheRead?: number
  cache5m?: number
  cache1h?: number
  requests?: number
  web?: number
}

interface BandedCostRow {
  product: string
  model: string
  cost_type: string
  context_window: string | null
  cents: number
}

const USAGE_TRUTH: BandedUsageRow[] = [
  { product: 'claude_code', model: 'claude-opus-5', context_window: '0-200k', in: 100, out: 50, cacheRead: 10, cache5m: 3, cache1h: 2, requests: 4, web: 2 },
  { product: 'claude_code', model: 'claude-opus-5', context_window: '200k+', in: 40, out: 20, cacheRead: 5, requests: 1, web: 1 },
  { product: 'claude_code', model: 'claude-sonnet-5', context_window: '0-200k', in: 30, out: 15, requests: 2 },
  { product: 'chat', model: 'claude-opus-5', context_window: '0-200k', in: 7, out: 3, requests: 1 },
]

const COST_TRUTH: BandedCostRow[] = [
  { product: 'claude_code', model: 'claude-opus-5', cost_type: 'tokens', context_window: '0-200k', cents: 1234 },
  { product: 'claude_code', model: 'claude-opus-5', cost_type: 'tokens', context_window: '200k+', cents: 567 },
  { product: 'claude_code', model: 'claude-sonnet-5', cost_type: 'tokens', context_window: '0-200k', cents: 89 },
  { product: 'chat', model: 'claude-opus-5', cost_type: 'tokens', context_window: '0-200k', cents: 45 },
]

const wireUsageRow = (r: BandedUsageRow, contextWindow: string | null) => ({
  actor: actor(),
  product: r.product,
  model: r.model,
  context_window: contextWindow,
  uncached_input_tokens: r.in,
  output_tokens: r.out,
  cache_read_input_tokens: r.cacheRead ?? 0,
  cache_creation: {
    ephemeral_5m_input_tokens: r.cache5m ?? 0,
    ephemeral_1h_input_tokens: r.cache1h ?? 0,
  },
  total_tokens: r.in + r.out,
  requests: r.requests ?? 0,
  ...(r.web !== undefined ? { server_tool_use: { web_search_requests: r.web } } : {}),
})

const wireCostRow = (r: BandedCostRow, contextWindow: string | null) => ({
  actor: actor(),
  currency: 'USD',
  amount: String(r.cents),
  cost_type: r.cost_type,
  product: r.product,
  model: r.model,
  context_window: contextWindow,
  requests: null,
})

function collapseUsage(rows: BandedUsageRow[]): BandedUsageRow[] {
  const byKey = new Map<string, BandedUsageRow>()
  for (const r of rows) {
    const key = `${r.product}\u0000${r.model}`
    const into = byKey.get(key)
    if (!into) {
      byKey.set(key, { ...r, context_window: null })
      continue
    }
    into.in += r.in
    into.out += r.out
    into.cacheRead = (into.cacheRead ?? 0) + (r.cacheRead ?? 0)
    into.cache5m = (into.cache5m ?? 0) + (r.cache5m ?? 0)
    into.cache1h = (into.cache1h ?? 0) + (r.cache1h ?? 0)
    into.requests = (into.requests ?? 0) + (r.requests ?? 0)
    if (r.web !== undefined) into.web = (into.web ?? 0) + r.web
  }
  return [...byKey.values()]
}

function collapseCost(rows: BandedCostRow[]): BandedCostRow[] {
  const byKey = new Map<string, BandedCostRow>()
  for (const r of rows) {
    const key = `${r.product}\u0000${r.model}\u0000${r.cost_type}`
    const into = byKey.get(key)
    if (!into) {
      byKey.set(key, { ...r, context_window: null })
      continue
    }
    into.cents += r.cents
  }
  return [...byKey.values()]
}

interface DayTruth {
  usage: BandedUsageRow[]
  cost: BandedCostRow[]
}

function fakeClient(
  byDay: Record<string, DayTruth>,
  mode: 'grouped' | 'never-banded' = 'grouped',
): AnthropicEnterpriseClient {
  const day = (s: string) => s.slice(0, 10)
  const banded = (groupBy: string[] | undefined) =>
    mode === 'grouped' && (groupBy ?? []).includes('context_window')
  return {
    getUserUsageReport: async ({ startingAt, groupBy }: { startingAt: string; groupBy?: string[] }) => {
      const truth = byDay[day(startingAt)]?.usage ?? []
      const rows = banded(groupBy) ? truth : collapseUsage(truth)
      return { has_more: false, next_page: null, data: rows.map((r) => wireUsageRow(r, r.context_window)) }
    },
    getUserCostReport: async ({ startingAt, groupBy }: { startingAt: string; groupBy?: string[] }) => {
      const truth = byDay[day(startingAt)]?.cost ?? []
      const rows = banded(groupBy) ? truth : collapseCost(truth)
      return { has_more: false, next_page: null, data: rows.map((r) => wireCostRow(r, r.context_window)) }
    },
  } as unknown as AnthropicEnterpriseClient
}

async function poll(
  byDay: Record<string, DayTruth>,
  mode: 'grouped' | 'never-banded' = 'grouped',
): Promise<void> {
  const days = Object.keys(byDay).sort()
  await runEnterpriseAnalyticsPoll(t.db, fakeClient(byDay, mode), {
    startingAt: days[0]!,
    endingAt: days[days.length - 1]!,
    externalOrgId: ORG,
  })
}

const transform = (startingAt = DAY, endingAt = DAY) =>
  runProviderTransform(t.db, { startingAt, endingAt, source: SOURCE })

async function grainRollup(): Promise<unknown[]> {
  return [
    ...(await t.client`
      SELECT date::text AS date, tool,
             COALESCE(model, '') AS model, COALESCE(cost_type, '') AS cost_type,
             SUM(cost_usd)::text AS cost_usd,
             SUM(input_tokens)::text AS input_tokens,
             SUM(output_tokens)::text AS output_tokens,
             SUM(cache_read_tokens)::text AS cache_read_tokens,
             SUM(cache_creation_tokens)::text AS cache_creation_tokens,
             SUM(requests)::text AS requests,
             SUM(web_search_requests)::text AS web_search_requests
        FROM provider_usage_fact
       WHERE source = ${SOURCE}
       GROUP BY date, tool, COALESCE(model, ''), COALESCE(cost_type, '')
       ORDER BY date, tool, COALESCE(model, ''), COALESCE(cost_type, '')`),
  ]
}

async function factRows(): Promise<
  Array<{ date: string; tool: string; model: string | null; cost_type: string | null; context_window: string | null; cost_usd: string | null; input_tokens: string | null }>
> {
  return [
    ...(await t.client`
      SELECT date::text AS date, tool, model, cost_type, context_window,
             cost_usd::text AS cost_usd, input_tokens::text AS input_tokens
        FROM provider_usage_fact
       WHERE source = ${SOURCE}
       ORDER BY date, tool, COALESCE(model, ''), COALESCE(cost_type, ''), COALESCE(context_window, '')`),
  ] as never
}

async function reset(): Promise<void> {
  await t.client`DELETE FROM provider_usage_fact`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM pending_placement`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ctx', displayName: 'CTX' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ctx', code: 'ctx-bu', displayName: 'CTX', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ctx', email: EMAIL, regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(reset)

describe('T1 — conservation across the grain change', () => {
  it('the per-(date, tool, model, cost_type) rollup equals the committed pre-change golden', async () => {
    await poll({ [DAY]: { usage: USAGE_TRUTH, cost: COST_TRUTH } })
    await transform()

    const rollup = await grainRollup()

    if (process.env.WRITE_GOLDEN) {
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(rollup, null, 2)}\n`)
      console.warn(`[golden] wrote ${GOLDEN_PATH} — commit it with the change that is MEANT to move it`)
      return
    }

    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as unknown[]
    expect(JSON.stringify(golden)).toContain('18.01')
    expect(golden.length).toBeGreaterThan(0)
    expect(rollup).toEqual(golden)

    const rows = await factRows()
    const opusCost = rows.filter(
      (r) => r.tool === 'claude-code' && r.model === 'claude-opus-5' && r.cost_type === 'tokens',
    )
    expect(opusCost.map((r) => r.context_window).sort()).toEqual(['0-200k', '200k+'])
    expect(opusCost.map((r) => r.cost_usd).sort()).toEqual(['12.340000', '5.670000'])
  })
})

describe('T2 — the windowed prune heals NULL-band history', () => {
  it('re-polled days replace NULL-band rows wholesale; out-of-window days keep theirs', async () => {
    await poll(
      {
        [OLD_DAY]: { usage: USAGE_TRUTH, cost: COST_TRUTH },
        [DAY]: { usage: USAGE_TRUTH, cost: COST_TRUTH },
      },
      'never-banded',
    )
    await transform(OLD_DAY, DAY)

    const before = await factRows()
    expect(before.length).toBeGreaterThan(0)
    expect(before.every((r) => r.context_window === null)).toBe(true)

    await poll({ [DAY]: { usage: USAGE_TRUTH, cost: COST_TRUTH } })
    await transform(DAY, DAY)

    const after = await factRows()
    const dayRows = after.filter((r) => r.date === DAY)
    const oldRows = after.filter((r) => r.date === OLD_DAY)

    expect(dayRows.length).toBeGreaterThan(0)
    expect(dayRows.every((r) => r.context_window !== null)).toBe(true)
    expect(dayRows.some((r) => r.context_window === '200k+')).toBe(true)

    expect(oldRows.length).toBeGreaterThan(0)
    expect(oldRows.every((r) => r.context_window === null)).toBe(true)
  })
})

describe('T3 — band tolerance (the no-enum rationale, at rest)', () => {
  it('an unrecognised band string lands verbatim in the fact column', async () => {
    await poll({
      [DAY]: {
        usage: [{ product: 'claude_code', model: 'claude-opus-5', context_window: '1m+', in: 10, out: 5, requests: 1 }],
        cost: [{ product: 'claude_code', model: 'claude-opus-5', cost_type: 'tokens', context_window: '1m+', cents: 300 }],
      },
    })
    await transform()

    const rows = await factRows()
    expect(rows.length).toBe(2)
    expect(rows.every((r) => r.context_window === '1m+')).toBe(true)
  })

  it('an explicit null and a whitespace-only value both land as NULL; a padded band is trimmed', async () => {
    await poll({
      [DAY]: {
        usage: [
          { product: 'claude_code', model: 'claude-opus-5', context_window: null, in: 10, out: 5 },
          { product: 'claude_code', model: 'claude-sonnet-5', context_window: '   ', in: 20, out: 10 },
          { product: 'chat', model: 'claude-opus-5', context_window: ' 0-200k ', in: 5, out: 2 },
        ],
        cost: [{ product: 'claude_code', model: 'claude-opus-5', cost_type: 'tokens', context_window: null, cents: 100 }],
      },
    })
    await transform()

    const rows = await factRows()
    const byModelTool = (tool: string, model: string) =>
      rows.filter((r) => r.tool === tool && r.model === model)
    expect(byModelTool('claude-code', 'claude-opus-5').map((r) => r.context_window)).toEqual([null, null])
    expect(byModelTool('claude-code', 'claude-sonnet-5').map((r) => r.context_window)).toEqual([null])
    expect(byModelTool('claude-ai', 'claude-opus-5').map((r) => r.context_window)).toEqual(['0-200k'])
  })
})

describe('T4 — grainKey and the unique index agree on the extended grain', () => {
  const fact = (over: Partial<FactRow>): FactRow => ({
    source: SOURCE,
    provider: 'anthropic',
    providerOrgId: null,
    providerEnterpriseId: null,
    teammateId,
    actorRef: EMAIL,
    date: DAY,
    tool: 'claude-code',
    model: 'claude-opus-5',
    costType: 'tokens',
    currency: 'USD',
    costUsd: 5,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    requests: null,
    webSearchRequests: null,
    contextWindow: '0-200k',
    ...over,
  })

  it('two facts differing only in context_window have distinct grain keys', () => {
    expect(grainKey(fact({}))).not.toBe(grainKey(fact({ contextWindow: '200k+' })))
    expect(grainKey(fact({ contextWindow: null }))).not.toBe(grainKey(fact({})))
  })

  it('two bands occupy two rows; re-upserting one updates in place', async () => {
    await upsertProviderUsageFact(t.db, fact({}))
    await upsertProviderUsageFact(t.db, fact({ contextWindow: '200k+', costUsd: 7 }))

    let rows = await factRows()
    expect(rows.map((r) => [r.context_window, r.cost_usd])).toEqual([
      ['0-200k', '5.000000'],
      ['200k+', '7.000000'],
    ])

    await upsertProviderUsageFact(t.db, fact({ costUsd: 9 }))
    rows = await factRows()
    expect(rows.map((r) => [r.context_window, r.cost_usd])).toEqual([
      ['0-200k', '9.000000'],
      ['200k+', '7.000000'],
    ])
  })
})
