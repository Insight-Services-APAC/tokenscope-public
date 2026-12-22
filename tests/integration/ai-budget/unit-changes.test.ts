// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { createCapturingDb, type CapturingDb } from '../volume/harness'
import type { Session } from '../../../server/utils/auth'
import type { H3Event } from 'h3'
import { resolveServerClock } from '../../../shared/reports/clock'
import { loadUnitForecast } from '../../../server/ai-budget/unit-forecast'
import type { UnitChanges } from '../../../shared/ai-budget/unit-changes'

const hoisted = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('../../../server/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/index')>()
  return { ...actual, getDb: () => hoisted.db ?? actual.getDb() }
})

const { default: changesGet } = await import('../../../server/api/v1/ai-budget/unit-changes.get')

const NOW = new Date('2026-11-20T10:00:00Z')
const P_KESTREL = '9a1e0000-0000-4000-8000-0000000000a1'
const P_HARBOUR = '9a1e0000-0000-4000-8000-0000000000a2'
const P_PAST = '9a1e0000-0000-4000-8000-0000000000a3'
const P_FAR = '9a1e0000-0000-4000-8000-0000000000a4'
const P_OTHER = '9a1e0000-0000-4000-8000-0000000000a5'
const P_NOBODY = '9a1e0000-0000-4000-8000-0000000000a9'

let t: TestDb
let cap: CapturingDb
const region: Record<'one' | 'two', string> = { one: '', two: '' }
const unit: Record<'A' | 'B' | 'C' | 'D', string> = { A: '', B: '', C: '', D: '' }
const who: Record<string, string> = {}
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const days = (from: string, to: string): string[] => {
  const out: string[] = []
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.parse(`${to}T00:00:00Z`); ms += 86_400_000) out.push(new Date(ms).toISOString().slice(0, 10))
  return out
}

async function billedDay(d: string, u: string, r: string, usd: number) {
  await t.client`
    INSERT INTO billed_unit_daily (day, grain, tool, cost_class, region_id, cost_owning_unit_id, amount_usd)
    VALUES (${d}::date, 'day', 'claude-code', 'metered', ${r}::uuid, ${u}::uuid, ${usd})`
}

async function person(key: string, role: string, u: string, r: string) {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active)
    VALUES (${'oid-uc-' + key}, ${key + '@uc.test'}, ${'Person ' + key}, ${role}, ${r}::uuid, ${u}::uuid, true)
    RETURNING id::text AS id`
  who[key] = row!.id
}

async function rollup(key: string, d: string, usd: number, tool: string, model: string | null, project: string | null = null) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${d}::date, tm.id, tm.region_id, tm.org_unit_id, ${project}::uuid, ${tool}, ${model}, 'provider-usage', 'own-tag', ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${who[key]}::uuid`
}

async function budget(u: string, month: string, usd: number) {
  const [seed] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('cou', ${u}::uuid, NULL, ${usd}, tstzrange(${month + '-01T00:00:00Z'}::timestamptz, (${month + '-01T00:00:00Z'}::timestamptz + interval '1 month')), 'baseline', ${seed!.id}::uuid)`
}

async function project(id: string, code: string, name: string, u: string, r: string, end: string | null) {
  await t.client`
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
    VALUES (${id}::uuid, ${code}, ${'h-' + code}, ${name}, 'billable', ${r}::uuid, ${u}::uuid, ${end}::timestamptz)`
}

async function manage(projectId: string, key: string) {
  await t.client`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${projectId}::uuid, ${who[key]}::uuid, tstzrange('2026-01-01'::timestamptz, NULL), 'manager')`
}

async function switches(m365: boolean, aiBudget = true) {
  await t.client`
    INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', ${m365}, ${aiBudget})
    ON CONFLICT (key) DO UPDATE SET m365_copilot = EXCLUDED.m365_copilot, ai_budget = EXCLUDED.ai_budget`
  await t.client`DELETE FROM m365_tenant`
  if (m365) await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000b1', 'Fixture')`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget,m365-copilot'
  cap = createCapturingDb(t.url)
  hoisted.db = cap.db
  region.one = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('uc-r1', 'UC R1') RETURNING id::text AS id`)[0]!.id
  region.two = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('uc-r2', 'UC R2') RETURNING id::text AS id`)[0]!.id
  const mk = async (code: 'A' | 'B' | 'C' | 'D', r: string) => {
    unit[code] = (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${r}::uuid, ${'uc.' + code}::ltree, ${'uc' + code}, ${'Unit ' + code}, 'bu', true) RETURNING id::text AS id`
    )[0]!.id
  }
  await mk('A', region.one)
  await mk('B', region.one)
  await mk('C', region.two)
  await mk('D', region.one)

  await person('platform', 'platform-admin', unit.A, region.one)
  await person('finance', 'developer', unit.A, region.one)
  await person('regionAdmin', 'admin', unit.A, region.one)
  await person('ownerA', 'developer', unit.A, region.one)
  await person('ownerC', 'developer', unit.C, region.two)
  await person('dev', 'developer', unit.A, region.one)
  await person('mira', 'developer', unit.A, region.one)
  await person('jo', 'developer', unit.A, region.one)
  await person('p1', 'developer', unit.A, region.one)
  await person('p2', 'developer', unit.A, region.one)
  await person('p3', 'developer', unit.A, region.one)
  await person('b1', 'developer', unit.B, region.one)
  await person('c1', 'developer', unit.C, region.two)
  await t.client`INSERT INTO report_access_grant (teammate_id, permission) VALUES (${who.finance}::uuid, 'finance')`
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.A}::uuid, ${who.ownerA}::uuid)`
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unit.C}::uuid, ${who.ownerC}::uuid)`

  for (const d of days('2026-07-01', '2026-11-19')) {
    await billedDay(d, unit.A, region.one, 50)
    await billedDay(d, unit.B, region.one, 40)
    await billedDay(d, unit.C, region.two, 77)
    await billedDay(d, unit.D, region.one, 10)
  }
  for (const d of days('2026-09-01', '2026-11-19')) {
    await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', ${d}::date, ${NOW.toISOString()}::timestamptz)`
  }
  for (const m of ['2026-12', '2027-01', '2027-02', '2027-03']) await budget(unit.A, m, 1400)

  await project(P_KESTREL, 'UC-K', 'Kestrel', unit.A, region.one, null)
  await project(P_HARBOUR, 'UC-H', 'Harbour', unit.A, region.one, '2027-01-31T12:00:00Z')
  await project(P_PAST, 'UC-P', 'Old', unit.A, region.one, '2026-10-01T12:00:00Z')
  await project(P_FAR, 'UC-F', 'Far', unit.A, region.one, '2027-06-30T12:00:00Z')
  await project(P_OTHER, 'UC-O', 'Other unit project', unit.B, region.one, '2027-01-31T12:00:00Z')
  await manage(P_KESTREL, 'mira')
  await manage(P_HARBOUR, 'jo')

  await rollup('p1', '2026-08-05', 300, 'claude-code', 'claude-opus-4-8', P_KESTREL)
  await rollup('p1', '2026-08-06', 100, 'claude-code', 'claude-sonnet-4')
  await rollup('p2', '2026-09-05', 100, 'claude-code', 'claude-sonnet-4', P_HARBOUR)
  await rollup('p2', '2026-09-06', 150, 'claude-code', 'claude-opus-4-8', P_HARBOUR)
  await rollup('p3', '2026-10-05', 200, 'claude-code', 'claude-sonnet-4', P_HARBOUR)
  await rollup('p3', '2026-09-07', 60, 'claude-code', 'claude-sonnet-4', P_PAST)
  await rollup('p3', '2026-09-08', 60, 'claude-code', 'claude-sonnet-4', P_FAR)
  await rollup('p1', '2026-10-07', 40, 'copilot-cli', null)
  await rollup('p2', '2026-10-07', 60, 'copilot-cli', null)
  await rollup('b1', '2026-09-05', 9999, 'claude-code', 'claude-opus-4', P_OTHER)
  await rollup('c1', '2026-09-05', 8888, 'claude-code', 'claude-opus-4')

  await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2026-01-01', 0.01)`
  await t.client`INSERT INTO m365_policy_read (key, policies, groups, read_at) VALUES ('policy', 'ok', 'ok', now())`
  for (const [key, credits] of [['p1', 20000], ['p2', 12000], ['p3', 5000]] as const) {
    await t.client`INSERT INTO m365_person_day (teammate_id, day, credits, cost_owning_unit_id) VALUES (${who[key]}::uuid, '2026-10-15', ${credits}, ${unit.A}::uuid)`
  }
  await t.client`INSERT INTO m365_person_day (teammate_id, day, credits, cost_owning_unit_id) VALUES (${who.b1}::uuid, '2026-10-15', 90000, ${unit.B}::uuid)`
  await switches(true)
}, 240_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await cap?.end()
  await stopTestDb(t)
}, 30_000)

const session = (key: string, role: string): Session =>
  ({ teammateId: who[key], email: `${key}@uc.test`, displayName: key, role, regionId: region.one, orgPath: 'uc.A', issuedAt: NOW.toISOString() }) as Session

function ev(key: string, role: string, query: Record<string, string>): H3Event {
  const e = routeEvent({ method: 'GET', session: session(key, role), query })
  e.context.serverClock = resolveServerClock(NOW)
  return e
}

const call = (key: string, role: string, query: Record<string, string>) => changesGet(ev(key, role, query)) as Promise<UnitChanges>
const platform = (q: Record<string, string>) => call('platform', 'platform-admin', q)
const ownerA = (q: Record<string, string>) => call('ownerA', 'developer', q)

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

const forecastOf = (u: string) => loadUnitForecast(cap.db as never, { unitId: u, clock: resolveServerClock(NOW) })
const round2 = (n: number) => Math.round(n * 100) / 100

describe('who may read it', () => {
  it('an owner reads their own unit', async () => {
    const r = await ownerA({ unit: unit.A })
    expect(r.unit).toEqual({ id: unit.A, name: 'Unit A' })
  })

  it('an owner asking for a unit they do not own gets 404, in the same region and in another', async () => {
    expect(await status(ownerA({ unit: unit.B }))).toBe(404)
    expect(await status(ownerA({ unit: unit.C }))).toBe(404)
    expect(await status(call('ownerC', 'developer', { unit: unit.A }))).toBe(404)
    expect(await status(call('ownerC', 'developer', { unit: unit.C }))).toBe(200)
  })

  it('platform admins and finance readers read any unit; a region admin who owns nothing and a developer get 403', async () => {
    expect(await status(platform({ unit: unit.C }))).toBe(200)
    expect(await status(call('finance', 'developer', { unit: unit.B }))).toBe(200)
    expect(await status(call('regionAdmin', 'admin', { unit: unit.A }))).toBe(403)
    expect(await status(call('dev', 'developer', { unit: unit.A }))).toBe(403)
  })

  it('a unit that does not exist is 404 for a platform admin', async () => {
    expect(await status(platform({ unit: '9a1e0000-0000-4000-8000-0000000000ff' }))).toBe(404)
  })

  it('is 404 for everyone while the ai-budget switch is off', async () => {
    await switches(true, false)
    try {
      expect(await status(platform({ unit: unit.A }))).toBe(404)
      expect(await status(ownerA({ unit: unit.A }))).toBe(404)
    } finally {
      await switches(true, true)
    }
  })
})

describe('a bad query is 400', () => {
  const cases: [string, Record<string, string>][] = [
    ['no unit', {}],
    ['a unit that is not an id', { unit: 'abc' }],
    ['a share that is not offered', { unit: '', changes: 'model:30' }],
    ['a project id that is not an id', { unit: '', changes: 'end:abc' }],
    ['two model shares', { unit: '', changes: 'model:25,model:50' }],
    ['two people changes', { unit: '', changes: 'people:anthropic:10,people:github:20' }],
    ['a tool that is not offered', { unit: '', changes: 'people:microsoft:10' }],
    ['the same project twice', { unit: '', changes: `end:${P_HARBOUR},end:${P_HARBOUR}` }],
    ['an unknown change', { unit: '', changes: 'delete:everything' }],
    ['too many changes', { unit: '', changes: Array.from({ length: 9 }, (_, i) => `end:9a1e0000-0000-4000-8000-00000000010${i}`).join(',') }],
  ]
  it.each(cases)('%s', async (_name, q) => {
    const query = { ...q }
    if ('unit' in query && query.unit === '') query.unit = unit.A
    expect(await status(platform(query))).toBe(400)
  })
})

describe('the series and the sentence', () => {
  it('holds the last four actual months and the next four, against the unit budget', async () => {
    const r = await platform({ unit: unit.A })
    expect(r.series.map((s) => [s.month, s.kind])).toEqual([
      ['2026-07', 'actual'], ['2026-08', 'actual'], ['2026-09', 'actual'], ['2026-10', 'actual'],
      ['2026-12', 'forecast'], ['2027-01', 'forecast'], ['2027-02', 'forecast'], ['2027-03', 'forecast'],
    ])
    const f = await forecastOf(unit.A)
    r.series.slice(4).forEach((s, i) => {
      expect(s.baseUsd).toBe(f.months.next[i]!.baseForecastUsd)
      expect(s.withChangesUsd).toBe(s.baseUsd)
      expect(s.budgetUsd).toBe(1400)
    })
    expect(r.anyOn).toBe(false)
  })

  it('says how far over the unit runs and asks for a change when none is on', async () => {
    const r = await platform({ unit: unit.A })
    expect(r.sentence).toBe('Without change Unit A runs over budget every month to Mar, by $133 in Mar. Switch on a change to see what it does.')
    expect(r.note).toContain('changes nothing in the product or at Microsoft')
  })

  it('says why there is no forecast when too few days are settled', async () => {
    const e = routeEvent({ method: 'GET', session: session('platform', 'platform-admin'), query: { unit: unit.A } })
    e.context.serverClock = resolveServerClock(new Date('2026-09-10T10:00:00Z'))
    const r = (await changesGet(e)) as UnitChanges
    expect(r.forecast.available).toBe(false)
    expect(r.sentence).toMatch(/^There is no forecast for Unit A yet\. .*14 are needed/)
  })

  it('says there is no budget to compare with, for a unit without one', async () => {
    const r = await platform({ unit: unit.B })
    expect(r.sentence).toMatch(/^Unit B has no monthly budget to compare with\. Without change it runs about \$\d[\d,]* a month to Mar\./)
  })
})

describe('what each change is worth', () => {
  it('moves a share of frontier-model work: worth = frontier a month x share x (1 - price ratio), Claude only, naming the two managers', async () => {
    const f = await forecastOf(unit.A)
    const mix = f.modelMix!
    expect(mix.frontierMonthlyUsd).toBe(150)
    const r = await platform({ unit: unit.A, changes: 'model:50' })
    const offer = r.offers.find((o) => o.kind === 'model-share')!
    const c50 = offer.choices.find((c) => c.value === 'model:50')!
    expect(c50.on).toBe(true)
    expect(c50.monthlyUsd).toBe(-round2(150 * 0.5 * (1 - mix.cheaperModelPriceRatio!)))
    expect(offer.choices.find((c) => c.value === 'model:25')!.monthlyUsd).toBe(-round2(150 * 0.25 * (1 - mix.cheaperModelPriceRatio!)))
    expect(offer.detail).toContain('GitHub Copilot spend carries no model')
    expect(offer.who).toContain('Person mira')
    expect(offer.who).toContain('Person jo')
    expect(offer.who).not.toContain('Person p1')
    r.series.slice(4).forEach((s, i) => expect(s.withChangesUsd).toBeCloseTo(f.months.next[i]!.baseForecastUsd! + c50.monthlyUsd, 2))
  })

  it('removes the project spend after its end date, only in the months that start after it, and lists no other unit project', async () => {
    const r = await platform({ unit: unit.A, changes: `end:${P_HARBOUR}` })
    const ends = r.offers.filter((o) => o.kind === 'project-end')
    expect(ends.map((o) => o.title)).toEqual(['Harbour ends on 31 Jan 2027'])
    expect(ends[0]!.who).toBe("Already in the project's dates.")
    expect(ends[0]!.fromMonth).toBe('2027-02')
    expect(ends[0]!.choices[0]!.monthlyUsd).toBe(-150)
    const f = await forecastOf(unit.A)
    const w = r.series.slice(4).map((s) => s.withChangesUsd)
    expect(w[0]).toBe(f.months.next[0]!.baseForecastUsd)
    expect(w[1]).toBe(f.months.next[1]!.baseForecastUsd)
    expect(w[2]).toBeCloseTo(f.months.next[2]!.baseForecastUsd! - 150, 2)
    expect(w[3]).toBeCloseTo(f.months.next[3]!.baseForecastUsd! - 150, 2)
    expect(JSON.stringify(r.offers)).not.toContain('Other unit project')
  })

  it("reads the end date as exclusive: an end at 1 Mar 00:00 has 28 Feb as its last day, and an end at today's 00:00 has passed", async () => {
    try {
      await t.client`UPDATE project SET end_date = '2027-03-01T00:00:00Z' WHERE id = ${P_HARBOUR}::uuid`
      const r = await platform({ unit: unit.A, changes: `end:${P_HARBOUR}` })
      const ends = r.offers.filter((o) => o.kind === 'project-end')
      expect(ends.map((o) => [o.title, o.fromMonth])).toEqual([['Harbour ends on 28 Feb 2027', '2027-03']])
      const f = await forecastOf(unit.A)
      const w = r.series.slice(4).map((s) => s.withChangesUsd)
      expect(w.slice(0, 3)).toEqual(f.months.next.slice(0, 3).map((m) => m.baseForecastUsd))
      expect(w[3]).toBeCloseTo(f.months.next[3]!.baseForecastUsd! - 150, 2)

      await t.client`UPDATE project SET end_date = '2026-11-20T00:00:00Z' WHERE id = ${P_HARBOUR}::uuid`
      const gone = await platform({ unit: unit.A })
      expect(gone.offers.filter((o) => o.kind === 'project-end')).toEqual([])
    } finally {
      await t.client`UPDATE project SET end_date = '2027-01-31T12:00:00Z' WHERE id = ${P_HARBOUR}::uuid`
    }
  })

  it('adds N people at the unit typical spend per active person, for the tool chosen', async () => {
    const f = await forecastOf(unit.A)
    const typical = (tool: string) => f.typicalPerActivePersonUsd.find((x) => x.tool === tool)!.medianUsd
    const r = await platform({ unit: unit.A, changes: 'people:anthropic:20' })
    const offer = r.offers.find((o) => o.kind === 'more-people')!
    expect(offer.who).toBe('The Business Unit owner.')
    expect(offer.choices.find((c) => c.value === 'people:anthropic:20')!.monthlyUsd).toBe(round2(20 * typical('anthropic')))
    expect(offer.choices.find((c) => c.value === 'people:github:10')!.monthlyUsd).toBe(round2(10 * typical('github')))
    expect(offer.choices.filter((c) => c.on).map((c) => c.value)).toEqual(['people:anthropic:20'])
    r.series.slice(4).forEach((s, i) => expect(s.withChangesUsd).toBeCloseTo(f.months.next[i]!.baseForecastUsd! + 20 * typical('anthropic'), 2))
  })

  it('names the sentence after the changes: more people take a unit that was over budget further over', async () => {
    const r = await platform({ unit: unit.A, changes: 'people:anthropic:40' })
    expect(r.sentence).toMatch(/The changes switched on do not bring it back inside its budget\.$/)
  })

  it('brings the unit back inside when the changes are large enough', async () => {
    const r = await platform({ unit: unit.A, changes: `model:75,end:${P_HARBOUR}` })
    expect(r.sentence).toMatch(/^Without change Unit A runs over budget every month to Mar, by \$133 in Mar\. The changes switched on (bring it to within \$\d+ of its budget|keep it inside its budget) from Dec\.$/)
    expect(r.anyOn).toBe(true)
  })

  it('drops a change that is not on offer instead of applying it', async () => {
    const r = await platform({ unit: unit.A, changes: `end:${P_NOBODY},end:${P_FAR},end:${P_PAST}` })
    expect(r.applied).toEqual([])
    expect(r.anyOn).toBe(false)
  })

  it('reads the second region only for its own unit: the other region and unit are not in the figures', async () => {
    const c = await platform({ unit: unit.C })
    const f = await forecastOf(unit.C)
    expect(c.series.slice(4).map((s) => s.baseUsd)).toEqual(f.months.next.map((m) => m.baseForecastUsd))
    const a = await platform({ unit: unit.A })
    const mix = (await forecastOf(unit.A)).modelMix!
    expect(mix.frontierMonthlyUsd).toBe(150)
    expect(JSON.stringify(a.offers)).not.toContain('Other unit project')
  })
})

describe('the Microsoft limit', () => {
  it('works out the worth and the people who reach it from last month credits at the credit price, counts only', async () => {
    const r = await platform({ unit: unit.A })
    const o = r.offers.find((x) => x.kind === 'microsoft-limit')!
    expect(o.who).toBe("Set in Microsoft's admin centre.")
    expect(o.inBars).toBe(false)
    const by = Object.fromEntries(o.choices.map((c) => [c.value, c]))
    expect(by['limit:100']).toMatchObject({ monthlyUsd: -120, people: 2 })
    expect(by['limit:150']).toMatchObject({ monthlyUsd: -50, people: 1 })
    expect(by['limit:250']).toMatchObject({ monthlyUsd: 0, people: 0 })
    expect(JSON.stringify(o)).not.toContain('Person p')
    expect(r.series.slice(4).every((s) => s.withChangesUsd === s.baseUsd)).toBe(true)
  })

  it('is absent while Microsoft is off, with no tenant, or when the policies cannot be read', async () => {
    await switches(false)
    try {
      expect((await platform({ unit: unit.A })).offers.some((x) => x.kind === 'microsoft-limit')).toBe(false)
    } finally {
      await switches(true)
    }
    await t.client`DELETE FROM m365_tenant`
    try {
      expect((await platform({ unit: unit.A })).offers.some((x) => x.kind === 'microsoft-limit')).toBe(false)
    } finally {
      await switches(true)
    }
    await t.client`UPDATE m365_policy_read SET policies = 'denied'`
    try {
      expect((await platform({ unit: unit.A })).offers.some((x) => x.kind === 'microsoft-limit')).toBe(false)
    } finally {
      await t.client`UPDATE m365_policy_read SET policies = 'ok'`
    }
  })

  it('says so when a credit has no price, instead of a worth', async () => {
    await t.client`UPDATE m365_price SET retired_at = now()`
    try {
      const o = (await platform({ unit: unit.A })).offers.find((x) => x.kind === 'microsoft-limit')!
      expect(o.choices).toEqual([])
      expect(o.unavailable).toMatch(/No credit price/)
    } finally {
      await t.client`UPDATE m365_price SET retired_at = NULL`
    }
  })
})

describe('cost', () => {
  it('a unit with no Claude model spend says so on the model change', async () => {
    const r = await platform({ unit: unit.D })
    const o = r.offers.find((x) => x.kind === 'model-share')!
    expect(o.unavailable).not.toBeNull()
    expect(o.choices).toEqual([])
  })

  it.each([['a platform admin', platform], ['the owner of the unit', ownerA]])('sends at most 12 SQL statements for %s, the forecast and the request set-up included', async (_who, as) => {
    cap.drain()
    await as({ unit: unit.A, changes: 'model:50' })
    // why(invariant): the volume gate leaves the per-request set_config context statement out of its count; this counts the same way.
    const n = cap.drain().filter((st) => !/set_config\('(app\.user_region_id|work_mem)'/.test(st.text)).length
    console.warn(`[unit-changes] statements ${n}`)
    expect(n).toBeLessThanOrEqual(12)
  })
})
