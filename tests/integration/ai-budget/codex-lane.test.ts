// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import type { H3Event } from 'h3'
import { resolveServerClock } from '../../../shared/reports/clock'
import summaryGet from '../../../server/api/v1/ai-budget/summary.get'
import toolsGet from '../../../server/api/v1/ai-budget/tools.get'
import exportGet from '../../../server/api/v1/ai-budget/export.get'
import budgetsPut from '../../../server/api/v1/ai-budget/budgets.put'
import type { AiBudgetSummary, AiBudgetTools, CodexPanel } from '../../../shared/ai-budget/types'

const NOW = new Date('2026-11-20T10:00:00Z')
const PLATFORM = '9a1e0000-0000-4000-8000-0000000000a1'

let t: TestDb
let regionId = ''
let unitId = ''
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

async function codex(d: string, model: string, usd: number, tokens: number, provenance = 'otel', unpriced = 0, unpricedRecords = 0) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, unpriced_tokens, unpriced_records, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, ${unitId}::uuid, 'codex', ${model}, ${provenance}, 'own-tag', ${usd}, ${tokens}, ${unpriced}, ${unpricedRecords}, 1
      FROM teammate tm WHERE tm.id = ${PLATFORM}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  const [r] = await t.db.insert(schema.region).values({ code: 'cx-r', displayName: 'CX R' }).returning()
  regionId = r!.id
  unitId = (
    await t.db.insert(schema.orgUnit).values({ regionId, path: 'cx.u', code: 'cxu', displayName: 'Unit cx', unitType: 'bu', isCostOwningUnit: true }).returning()
  )[0]!.id
  await t.db.insert(schema.teammate).values({ id: PLATFORM, entraOid: 'oid-cx', email: 'cx@x.test', role: 'platform-admin', regionId, orgUnitId: unitId })

  await codex('2026-03-05', 'gpt-5', 20, 1000)
  await codex('2026-03-06', 'gpt-5-mini', 0, 500, 'provider-usage')
  await codex('2026-04-02', 'gpt-5-mini', 0, 700)
  await codex('2026-11-19', 'codex-mixed-models', 3, 90)
  await codex('2026-11-20', 'gpt-5', 99, 100)
  await codex('2025-06-10', 'gpt-5-mini', 0, 800)
  await codex('2024-07-08', 'gpt-5', 5, 1000, 'otel', 300)
  await codex('2023-05-04', 'gpt-5', 5, 1000, 'otel', 0, 1)
  await codex('2022-09-12', 'gpt-5', 0, 0, 'otel', 0, 1)
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

const ev = (query?: Record<string, string>, method = 'GET', body?: unknown): H3Event => {
  const session = { teammateId: PLATFORM, email: 'cx@x.test', displayName: 'cx', role: 'platform-admin', regionId, orgPath: 'cx.u', issuedAt: new Date().toISOString() } as Session
  const e = routeEvent({ method, session, query, body })
  e.context.serverClock = resolveServerClock(NOW)
  return e
}

describe('OpenAI Codex in the company AI budget', () => {
  it('summary: Codex is an indicative tool, flagged estimated, outside the billed total and the forecast; today and unpriced usage are not counted as dollars', async () => {
    const s = (await summaryGet(ev({ year: '2026' }))) as AiBudgetSummary
    const c = s.tools.find((x) => x.tool === 'openai')!
    expect(c).toMatchObject({ label: 'OpenAI Codex', estimated: true, indicative: true, no_bill: false, forecast_year_usd: null })
    expect(c.spent_usd).toBeCloseTo(23, 2)
    expect(s.spent.codex_indicative_usd).toBeCloseTo(23, 2)
    expect(s.spent.billed_usd).toBe(0)
    expect(s.spent.total_usd).toBe(0)
    expect(s.spent.by_tool.find((x) => x.tool === 'openai')).toMatchObject({ estimated: true })
    expect(s.forecast.included).not.toContain('openai')
    expect(s.forecast.excluded.map((x) => x.tool)).not.toContain('openai')
    expect(s.codex!.note).toContain('No OpenAI bill is connected')
    expect(s.codex!.unpriced_months).toEqual(['2026-03', '2026-04'])
  })

  it('summary: a month whose rollup row is partly priced shows its priced dollars and is still flagged unpriced', async () => {
    const s = (await summaryGet(ev({ year: '2024' }))) as AiBudgetSummary
    expect(s.spent.codex_indicative_usd).toBeCloseTo(5, 2)
    expect(s.codex!.unpriced_months).toEqual(['2024-07'])
  })

  it('summary: a priced cell holding a record with no rate and no tokens (credits only) still flags its month', async () => {
    const s = (await summaryGet(ev({ year: '2023' }))) as AiBudgetSummary
    expect(s.spent.codex_indicative_usd).toBeCloseTo(5, 2)
    expect(s.codex!.unpriced_months).toEqual(['2023-05'])
  })

  it('summary: a year whose only Codex usage is a credits-only record reports unknown spend, never $0', async () => {
    const s = (await summaryGet(ev({ year: '2022' }))) as AiBudgetSummary
    expect(s.codex!.unpriced_months).toEqual(['2022-09'])
    expect(s.codex!.indicative_usd).toBeNull()
  })

  it('summary: a year with only unpriced Codex usage reports unknown spend, never $0', async () => {
    const s = (await summaryGet(ev({ year: '2025' }))) as AiBudgetSummary
    expect(s.codex!.indicative_usd).toBeNull()
    expect(s.spent.codex_indicative_usd).toBeNull()
  })

  it('summary months: a month with only unpriced usage is unknown, never $0; a partly priced month shows the priced part; a month not started is empty', async () => {
    const s = (await summaryGet(ev({ year: '2026' }))) as AiBudgetSummary
    const m = (k: string) => s.months.find((x) => x.month === k)!
    expect(m('2026-03').openai_usd).toBe(20)
    expect(m('2026-04').openai_usd).toBeNull()
    expect(m('2026-05').openai_usd).toBe(0)
    expect(m('2026-11').openai_usd).toBe(3)
    expect(m('2026-12').openai_usd).toBeNull()
    expect(m('2026-03').spent_usd).toBe(0)
  })

  it('summary chart: Codex accumulates on settled days before today only', async () => {
    const s = (await summaryGet(ev({ year: '2026' }))) as AiBudgetSummary
    const last = s.chart.days[s.chart.days.length - 1]!
    expect(last.day).toBe('2026-11-19')
    expect(last.openai).toBeCloseTo(23, 2)
  })

  it('by-tool: a Codex panel states no bill, shows the indicative amount and no forecast', async () => {
    const r = (await toolsGet(ev({ year: '2026' }))) as AiBudgetTools
    const p = r.panels.find((x) => x.tool === 'openai') as CodexPanel
    expect(p.shape).toBe('indicative-usage')
    expect(p.codex.indicative_usd).toBeCloseTo(23, 2)
    expect(p.forecast.status).toBe('none')
    expect(p.month.spent_usd).toBe(3)
    expect(p.chart.find((m) => m.month === '2026-04')!.spent_usd).toBeNull()
    expect(r.footer.tools.map((x) => x.tool)).toContain('openai')
    expect(r.footer.spent_usd).toBe(0)
  })

  it('a Codex tool budget can be set, and shows on the card and in the by-tool footer', async () => {
    await budgetsPut(ev({}, 'PUT', { level: 'tool', tool: 'openai', year: 2026, split: { mode: 'even', year_usd: '1200' } }))
    const s = (await summaryGet(ev({ year: '2026' }))) as AiBudgetSummary
    expect(s.tools.find((x) => x.tool === 'openai')!.budget_year_usd).toBe(1200)
    const r = (await toolsGet(ev({ year: '2026' }))) as AiBudgetTools
    expect(r.footer.tools.find((x) => x.tool === 'openai')!.budget_usd).toBe(1200)
    expect(s.tools.find((x) => x.tool === 'openai')!.status).toBe('no-forecast')
  })

  it('a Codex budget that indicative usage has already passed reads over, by the amount passed', async () => {
    await budgetsPut(ev({}, 'PUT', { level: 'tool', tool: 'openai', year: 2026, split: { mode: 'even', year_usd: '12' } }))
    const c = ((await summaryGet(ev({ year: '2026' }))) as AiBudgetSummary).tools.find((x) => x.tool === 'openai')!
    expect(c.status).toBe('over')
    expect(c.over_by_usd).toBeCloseTo(11, 2)
    const p = ((await toolsGet(ev({ year: '2026' }))) as AiBudgetTools).panels.find((x) => x.tool === 'openai')!
    expect(p.status).toBe('over')
    expect(p.over_by_usd).toBeCloseTo(11, 2)
  })

  it('CSV: a separate openai_codex_indicative_usd column, empty for an unknown month, outside spent_usd', async () => {
    const csv = (await exportGet(ev({ report: 'summary', year: '2026' }))) as string
    const rows = csv.split('\n')
    const header = rows.find((l) => l.startsWith('month,'))!.split(',')
    const col = header.indexOf('openai_codex_indicative_usd')
    expect(col).toBeGreaterThan(-1)
    const row = (m: string) => rows.find((l) => l.startsWith(`${m},`))!.split(',')
    expect(row('2026-03')[col]).toBe('20.00')
    expect(row('2026-04')[col]).toBe('')
    expect(row('2026-03')[header.indexOf('spent_usd')]).toBe('0.00')
  })
})
