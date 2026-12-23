// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import * as schema from '../../../drizzle/schema'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import usageHandler from '../../../server/api/v1/me/usage.get'
import toolHandler from '../../../server/api/v1/me/usage/tool.get'
import { teammateWindowDaily } from '../../../server/usage/me-usage-window'
import { resolveServerClock } from '../../../shared/reports/clock'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let me = ''
let projectId = ''
const INSTANCE = randomUUID()

const TODAY = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`)
const d = (n: number): string => new Date(TODAY.getTime() - n * 86_400_000).toISOString().slice(0, 10)
const D = { billed: d(25), fallback: d(24), otel: d(22), claudeApi: d(21), otelCopilot: d(20), partial: d(0) }

type Payload = Awaited<ReturnType<typeof usageHandler>>
type Row = Record<string, string>

function ev(query: string) {
  const path = `/api/v1/me/usage?${query}`
  const e = {
    method: 'GET',
    path,
    context: { params: {}, serverClock: resolveServerClock(new Date()) },
    node: {
      req: {
        method: 'GET',
        url: path,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', cookie: '' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  const session = {
    teammateId: me, email: 'sl@x.test', displayName: 'Sl', role: 'developer', regionId, orgPath: 'slu', issuedAt: new Date().toISOString(),
  } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof usageHandler>[0]
}

async function recon(day: string, category: string, usd: string, extra: { raw?: unknown; surfaces?: string[] } = {}) {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId: me, provider: 'github', enterpriseRef: 'ent-slu', licenseOrg: 'org-slu', periodDate: day, category,
    scope: 'teammate', regionId, orgUnitId, actualQty: '100', actualUnitType: 'ai-credits', actualUsd: usd,
    otelAttributedUsd: '0', deltaUsd: '0', spendClass: 'indicative', indicativeReason: 'copilot-pre-billing',
    disposition: 'untagged', status: 'proposed', raw: extra.raw ?? null, surfaces: extra.surfaces ?? null,
  })
}
async function fill(
  day: string, surface: string, cost: string,
  o: { activity?: string; reason?: string | null; tool?: string; children?: Array<[string, string, bigint]> } = {},
) {
  const [row] = await t.db.insert(schema.unaccountedUsage).values({
    teammateId: me, regionId, orgUnitId, day, tool: o.tool ?? 'copilot-cli', surface, costUsd: cost, tokens: 1000n,
    projectId, activity: o.activity ?? null, projectBasis: 'person-tag', modelGapReason: o.reason ?? null,
  }).returning()
  for (const [model, c, tok] of o.children ?? []) {
    await t.db.insert(schema.unaccountedUsageModel).values({ unaccountedUsageId: row!.id, model, costUsd: c, tokens: tok })
  }
}
async function billedFact(day: string, surface: string, model: string, usd: string) {
  await t.client`INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, dimension_source)
    VALUES ('github-billing', 'github', ${me}::uuid, ${day}::date, 'copilot-cli', ${model}, ${`ai-credits-billed:${surface}`}, ${usd}::numeric, 'ingest-snapshot')`
}
async function otel(day: string, tool: string, model: string, cost: string, tokens: bigint) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE, claudeSessionId: `conv-${randomUUID().slice(0, 8)}`, teammateId: me, projectId, regionId, orgUnitId,
    costOwningUnitId: orgUnitId, tool, model, tokenType: 'output', tokens, costUsd: cost, activity: 'Build',
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(`${day}T12:00:00.000Z`), sourceRunId: randomUUID(),
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'slu', displayName: 'SLU' }).returning()
  regionId = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'slu', code: 'slu-bu', displayName: 'SLU', unitType: 'bu', isCostOwningUnit: true }).returning()
  orgUnitId = ou!.id
  const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-slu', email: 'sl@slu.test', regionId, orgUnitId }).returning()
  me = tm!.id
  const [p] = await t.db.insert(schema.project).values({ code: 'SLU-1', codeHash: 'h-slu-1', displayName: 'SLU-1', type: 'billable', regionId, costOwningUnitId: orgUnitId }).returning()
  projectId = p!.id
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-slu', teammateId: me, projectCodeHash: 'h-slu-1', rawProjectCode: 'SLU-1',
    tool: 'claude-code', sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date(`${d(40)}T00:00:00Z`), regionId, orgUnitId, costOwningUnitId: orgUnitId,
  })

  await recon(D.billed, 'copilot_interactive', '20')
  await recon(D.billed, 'copilot_code_review', '7')
  await fill(D.billed, 'interactive', '20', { activity: 'Build', children: [['GPT-6.1 Terra', '12', 1200n], ['Claude Sonnet 5.5', '8', 800n]] })
  await fill(D.billed, 'code-review', '7', { children: [['Code Review model', '7', 700n]] })
  for (const [s, m, c] of [['interactive', 'GPT-6.1 Terra', '12'], ['interactive', 'Claude Sonnet 5.5', '8'], ['code-review', 'Code Review model', '7']] as const) {
    await billedFact(D.billed, s, m, c)
  }
  await recon(D.fallback, 'copilot_interactive', '10', {
    raw: [{ record: { used_cli: true, used_copilot_code_review_active: true } }], surfaces: ['interactive', 'code-review'],
  })
  await fill(D.fallback, 'interactive', '10', { reason: 'provider-day-grain' })
  await otel(D.otel, 'claude-code', 'claude-fable-5', '3', 1000n)
  await otel(D.otelCopilot, 'copilot-cli', 'gpt-6.1-terra', '2', 400n)
  await otel(d(1), 'claude-code', 'claude-fable-5', '1', 100n)
  await fill(D.claudeApi, 'interactive', '6', { tool: 'claude-code', activity: 'Build', children: [['claude-opus-5', '6', 5000n]] })
  const { runAggregateRollup } = await import('../../../server/workers/aggregate-rollup')
  await runAggregateRollup(t.db)
}, 300_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

const RANGE = `window=30&from=${d(30)}&to=${d(1)}`
const cents = (n: number): number => Math.round(n * 100)
const sum = (xs: Array<{ cost_usd: string }>): number => xs.reduce((a, x) => a + cents(Number(x.cost_usd)), 0)

let page: Payload
let month: Payload
let copilot: Payload
beforeAll(async () => {
  page = (await usageHandler(ev(RANGE))) as Payload
  month = (await usageHandler(ev(''))) as Payload
  copilot = (await toolHandler(ev(`tool=github-copilot&from=${d(30)}&to=${d(1)}`))) as Payload
})

describe('GET /me/usage on the spend layer: Top Models', () => {
  it('names Copilot money by canonical model: display names and ids merged, the review model labelled', () => {
    const rows = Object.fromEntries(page.model_mix.rows.map((r: Row) => [r.key, [r.label, r.cost_usd, r.gap_reason]]))
    expect(rows).toEqual({
      'gpt-6.1-terra': ['gpt-6.1-terra', '14.00', null],
      'claude-sonnet-5-5': ['claude-sonnet-5-5', '8.00', null],
      'copilot-code-review': ['Copilot code review', '7.00', null],
      'claude-opus-5': ['claude-opus-5', '6.00', null],
      'claude-fable-5': ['claude-fable-5', '4.00', null],
      '__null_model:provider-day-grain': ['Copilot day-grain money', '10.00', 'provider-day-grain'],
      '__null_model:unmodelled-provider-cost': ['Not split by model', '0.00', 'unmodelled-provider-cost'],
    })
    expect(page.model_mix.total_usd).toBe('49.00')
    expect(sum(page.model_mix.rows)).toBe(4900)
  })
})

describe('GET /me/usage on the spend layer: the daily chart and the totals beside it', () => {
  it('now includes API-reported money: Copilot by model and the Claude provider day', () => {
    const at = (day: string) => Object.fromEntries(page.series_by_model.filter((r: Row) => r.day === day).map((r: Row) => [r.model, r.cost_usd]))
    expect(at(D.billed)).toEqual({ 'gpt-6.1-terra': '12.00', 'claude-sonnet-5-5': '8.00', 'Copilot code review': '7.00' })
    expect(at(D.fallback)).toEqual({ 'Copilot day-grain money': '10.00' })
    expect(at(D.claudeApi)).toEqual({ 'claude-opus-5': '6.00' })
    expect(at(D.otelCopilot)).toEqual({ 'gpt-6.1-terra': '2.00' })
    expect(page.series.map((r: Row) => [r.day, r.cost_usd])).toEqual([
      [D.billed, '27.00'], [D.fallback, '10.00'], [D.otel, '3.00'], [D.claudeApi, '6.00'], [D.otelCopilot, '2.00'], [d(1), '1.00'],
    ])
  })

  it('adds up to the page\'s attributed headline total for the same window: 6.00 before, 49.00 now', async () => {
    const chartUsd = sum(page.series)
    expect(chartUsd).toBe(4900)
    expect(sum(page.series_by_model)).toBe(chartUsd)
    expect(cents(Number(page.fidelity.window_cost_usd))).toBe(chartUsd)
    expect(sum(page.mix.by_model)).toBe(chartUsd)
    expect(cents(Number(page.where_it_went.total_usd))).toBe(chartUsd)
    expect(cents(Number(page.model_mix.total_usd))).toBe(chartUsd)
    const window = { startIso: `${d(29)}T00:00:00.000Z`, endIso: new Date().toISOString() }
    expect(cents((await teammateWindowDaily(t.db, me, window, null)).totalUsd)).toBe(chartUsd)
  })

  it('each day\'s models add to that day, to the cent', () => {
    for (const day of page.series as Row[]) {
      const models = page.series_by_model.filter((r: Row) => r.day === day.day)
      expect(sum(models), day.day).toBe(cents(Number(day.cost_usd)))
    }
  })

  it('orders the legend by what each model cost in the window, and names every model the chart draws', () => {
    expect(page.mix.by_model.map((m: Row) => [m.model, m.cost_usd])).toEqual([
      ['gpt-6.1-terra', '14.00'], ['Copilot day-grain money', '10.00'], ['claude-sonnet-5-5', '8.00'],
      ['Copilot code review', '7.00'], ['claude-opus-5', '6.00'], ['claude-fable-5', '4.00'],
    ])
    const drawn = new Set(page.series_by_model.map((r: Row) => r.model))
    expect(new Set(page.mix.by_model.map((m: Row) => m.model))).toEqual(drawn)
  })

  it('leaves the headline This month figure alone', () => {
    // why(invariant): the fixture days are relative to today, so which of them fall in this UTC month moves with the date; the headline is every lane's money on those days, each billed day once
    const money: Array<[string, number]> = [
      [D.billed, 27], [D.fallback, 10], [D.otel, 3], [D.claudeApi, 6], [D.otelCopilot, 2], [d(1), 1],
    ]
    const monthStart = `${TODAY.toISOString().slice(0, 7)}-01`
    const expected = money.filter(([day]) => day >= monthStart).reduce((a, [, usd]) => a + usd, 0).toFixed(2)
    expect(month.month.spend_usd).toBe(expected)
    expect(month.where_it_went.total_usd).toBe(expected)
  })
})

describe('GET /me/usage on the spend layer: Copilot, where it was spent', () => {
  it('is produced by spendBySurface: the same amounts, and a day GitHub prices only as a whole is its own "not split" amount', () => {
    expect(copilot.copilot.surfaces).toEqual({
      mode: 'money',
      items: [
        { surface: 'interactive', label: 'CLI / IDE', usd: '22.00' },
        { surface: 'code-review', label: 'Code review', usd: '7.00' },
        { surface: 'unsplit', label: 'Not split by surface', usd: '10.00' },
      ],
    })
  })
  it('the surfaces add up to the Copilot money in the chart', () => {
    const items = copilot.copilot.surfaces.items as Row[]
    const chartRows = page.series_by_model
      .filter((r: Row) => ['gpt-6.1-terra', 'claude-sonnet-5-5', 'Copilot code review', 'Copilot day-grain money'].includes(r.model))
    expect(sum(items.map((i) => ({ cost_usd: i.usd! })))).toBe(sum(chartRows))
  })
})
