// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { createCapturingDb, type CapturingDb } from '../volume/harness'
import { resolveServerClock } from '../../../shared/reports/clock'
import { loadUnitForecast } from '../../../server/ai-budget/unit-forecast'

const NOW = new Date('2026-11-20T10:00:00Z')
const EARLY = new Date('2026-09-10T10:00:00Z')
const JAN = new Date('2027-01-06T10:00:00Z')

let t: TestDb
let cap: CapturingDb
const region: Record<'one' | 'two', string> = { one: '', two: '' }
const unit: Record<'A' | 'B' | 'C' | 'D' | 'G', string> = { A: '', B: '', C: '', D: '', G: '' }
const who: Record<string, string> = {}

const days = (from: string, to: string): string[] => {
  const out: string[] = []
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += 86_400_000) out.push(new Date(ms).toISOString().slice(0, 10))
  return out
}

async function billedDay(d: string, u: string, r: string, usd: number, tool = 'claude-code') {
  await t.client`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd)
    VALUES (${d}::date, 'day', ${tool}, 'metered', ${r}::uuid, ${u}::uuid, ${usd})`
}

async function person(key: string, u: string, r: string) {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active)
    VALUES (${'oid-uf-' + key}, ${key + '@uf.test'}, ${'Person ' + key}, 'developer', ${r}::uuid, ${u}::uuid, true)
    RETURNING id::text AS id`
  who[key] = row!.id
}

async function rollup(key: string, d: string, usd: number, tool: string, model: string | null) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, ${tool}, ${model}, 'provider-usage', 'own-tag', ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${who[key]}::uuid`
}

async function budget(u: string, month: string, usd: number) {
  const [seed] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('cou', ${u}::uuid, NULL, ${usd}, tstzrange(${month + '-01T00:00:00Z'}::timestamptz, (${month + '-01T00:00:00Z'}::timestamptz + interval '1 month')), 'baseline', ${seed!.id}::uuid)`
}

const load = (u: string, now: Date = NOW) => loadUnitForecast(cap.db as never, { unitId: u, clock: resolveServerClock(now) })

beforeAll(async () => {
  t = await startTestDb()
  cap = createCapturingDb(t.url)
  region.one = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('uf-r1', 'UF R1') RETURNING id::text AS id`)[0]!.id
  region.two = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('uf-r2', 'UF R2') RETURNING id::text AS id`)[0]!.id
  const mk = async (code: 'A' | 'B' | 'C' | 'D' | 'G', r: string) => {
    unit[code] = (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${r}::uuid, ${'uf.' + code}::ltree, ${'uf' + code}, ${'Unit ' + code}, 'bu', true) RETURNING id::text AS id`
    )[0]!.id
  }
  await mk('A', region.one)
  await mk('B', region.one)
  await mk('C', region.two)
  await mk('D', region.one)
  await mk('G', region.one)

  for (const d of days('2026-07-01', '2026-11-19')) {
    await billedDay(d, unit.A, region.one, 50)
    await billedDay(d, unit.B, region.one, 40)
    await billedDay(d, unit.C, region.two, 77)
  }
  for (const d of days('2026-09-01', '2026-11-19')) {
    await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', ${d}::date, ${NOW.toISOString()}::timestamptz)`
  }
  for (const d of days('2026-12-01', '2027-01-04')) await billedDay(d, unit.G, region.one, 20)
  for (const d of days('2026-12-01', '2027-01-04').filter((x) => x !== '2027-01-02'))
    await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', ${d}::date, ${JAN.toISOString()}::timestamptz) ON CONFLICT DO NOTHING`
  await budget(unit.A, '2026-11', 1400)
  await budget(unit.A, '2026-10', 1600)
  await budget(unit.A, '2026-12', 1500)
  await budget(unit.C, '2026-11', 100)

  await person('p1', unit.A, region.one)
  await person('p2', unit.A, region.one)
  await person('p3', unit.A, region.one)
  await person('b1', unit.B, region.one)
  await person('c1', unit.C, region.two)
  await rollup('p1', '2026-08-05', 300, 'claude-code', 'claude-opus-4')
  await rollup('p2', '2026-09-05', 100, 'claude-code', 'claude-sonnet-4')
  await rollup('p3', '2026-10-05', 200, 'claude-code', 'claude-sonnet-4')
  await rollup('p1', '2026-10-07', 40, 'copilot-cli', null)
  await rollup('p2', '2026-10-07', 60, 'copilot-cli', null)
  await rollup('b1', '2026-09-05', 9999, 'claude-code', 'claude-opus-4')
  await rollup('c1', '2026-09-05', 8888, 'claude-code', 'claude-opus-4')
}, 180_000)

afterAll(async () => {
  await cap?.end()
  await stopTestDb(t)
}, 30_000)

describe('unit forecast', () => {
  it('forecasts the unit from its own rows only, not a second unit or a second region', async () => {
    const a = await load(unit.A)
    expect(a.month.spentUsd).toBe(950)
    expect(a.month.forecastUsd).toBe(1500)
    expect(a.month.byTool).toEqual([{ tool: 'anthropic', spentUsd: 950, forecastUsd: 1500 }])
    const b = await load(unit.B)
    expect(b.month.spentUsd).toBe(760)
    expect(b.month.forecastUsd).toBe(1200)
    const c = await load(unit.C)
    expect(c.month.forecastUsd).toBe(2310)
    expect(a.month.settledThrough).toBe('2026-11-17')
  })

  it('names the first day the actual then forecast path passes the budget', async () => {
    const a = await load(unit.A)
    expect(a.month.budgetUsd).toBe(1400)
    expect(a.month.passesBudgetOn).toBe('2026-11-29')
    const day17 = a.daily.days.find((d) => d.day === '2026-11-17')!
    expect(day17).toMatchObject({ cumulativeActualUsd: 850, cumulativeForecastUsd: 850, partial: false })
    expect(a.daily.days.find((d) => d.day === '2026-11-18')).toMatchObject({ cumulativeActualUsd: null, partial: true })
    expect(a.daily.days.at(-1)!.cumulativeForecastUsd).toBe(1500)
    expect(a.daily.days.find((d) => d.day === '2026-11-10')!.cumulativeForecastUsd).toBeNull()
  })

  it('gives no pass-day and a null budget when the unit has none', async () => {
    const b = await load(unit.B)
    expect(b.month.budgetUsd).toBeNull()
    expect(b.month.passesBudgetOn).toBeNull()
  })

  it('names an early pass-day for a unit over budget at once and none for a unit that never crosses', async () => {
    const c = await load(unit.C)
    expect(c.month.budgetUsd).toBe(100)
    expect(c.month.passesBudgetOn).toBe('2026-11-02')
    await budget(unit.D, '2026-11', 5000)
    for (const d of days('2026-09-01', '2026-11-19')) await billedDay(d, unit.D, region.one, 10)
    const dd = await load(unit.D)
    expect(dd.month.passesBudgetOn).toBeNull()
  })

  it('gives no forecast and a reason when fewer than 14 days are settled', async () => {
    const a = await load(unit.A, EARLY)
    expect(a.month.forecastUsd).toBeNull()
    expect(a.month.passesBudgetOn).toBeNull()
    expect(a.month.byTool[0]!.forecastUsd).toBeNull()
    expect(a.incomplete.map((i) => i.kind)).toContain('too-few-settled-days')
    expect(a.incomplete[0]!.reason).toMatch(/14 are needed/)
    expect(a.daily.days.every((d) => d.cumulativeForecastUsd === null)).toBe(true)
  })

  it('an early-January forecast counts the settled days of December, and settled through stops at a coverage gap and says so', async () => {
    const g = await load(unit.G, JAN)
    expect(g.month.settledThrough).toBe('2027-01-01')
    expect(g.incomplete.map((i) => i.reason).join(' ')).toMatch(/gap/)
    expect(g.incomplete.map((i) => i.kind)).not.toContain('too-few-settled-days')
    expect(g.month.forecastUsd).not.toBeNull()
  })

  it('builds the last four complete months and the next four, across a year end', async () => {
    const a = await load(unit.A)
    expect(a.months.past).toEqual([
      { month: '2026-07', actualUsd: 1550, budgetUsd: null },
      { month: '2026-08', actualUsd: 1550, budgetUsd: null },
      { month: '2026-09', actualUsd: 1500, budgetUsd: null },
      { month: '2026-10', actualUsd: 1550, budgetUsd: 1600 },
    ])
    expect(a.months.next.map((m) => m.month)).toEqual(['2026-12', '2027-01', '2027-02', '2027-03'])
    for (const m of a.months.next) expect(m.baseForecastUsd).toBeCloseTo(1533.33, 2)
    expect(a.months.next[0]!.budgetUsd).toBe(1500)
    expect(a.months.next[1]!.budgetUsd).toBeNull()
    expect(a.daily.lastMonthCumulative.at(-1)).toEqual({ dayOfMonth: 31, cumulativeUsd: 1550 })
  })

  it('reports the frontier share and a cheaper-model ratio for Claude spend only', async () => {
    const a = await load(unit.A)
    expect(a.modelMix).not.toBeNull()
    expect(a.modelMix!.totalUsd).toBe(600)
    expect(a.modelMix!.frontierUsd).toBe(300)
    expect(a.modelMix!.frontierShare).toBe(0.5)
    expect(a.modelMix!.topFrontierModel).toBe('claude-opus-4')
    expect(a.modelMix!.frontierMonthlyUsd).toBe(100)
    expect(a.modelMix!.cheaperModelPriceRatio).toBeGreaterThan(0)
    expect(a.modelMix!.cheaperModelPriceRatio).toBeLessThan(1)
    expect(a.modelMix!.rows.map((r) => r.model)).not.toContain('unknown')
  })

  it('gives the median of the unit people active in the last three complete months, per tool', async () => {
    const a = await load(unit.A)
    expect(a.typicalPerActivePersonUsd).toEqual([
      { tool: 'anthropic', medianUsd: 200, people: 3 },
      { tool: 'github', medianUsd: 50, people: 2 },
    ])
  })

  it('stays within eight SQL statements', async () => {
    cap.drain()
    await load(unit.A)
    const statements = cap.drain().filter((s) => !/^\s*(BEGIN|COMMIT|SET|SELECT set_config)/i.test(s.text))
    expect(statements.length).toBeLessThanOrEqual(8)
  })
})
