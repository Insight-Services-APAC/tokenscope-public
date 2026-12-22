// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  AUDIENCE_KINDS,
  CAMPAIGN_MEASURES,
  campaignWindows,
  type AudienceKind,
  type AudienceRef,
  type CampaignMeasure,
  type CheckpointDay,
  type DayRange,
} from '../../../shared/finops/campaigns'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import {
  AUDIENCE_NOT_FOUND,
  MONTH_PER_WINDOW,
  avoidedUsdPerMonth,
  buildCampaignResult,
  currentWindow,
  eachDay,
  frontierSavingUsd,
  readWindow,
  showsReference,
  targetMet,
  type CampaignFacts,
  type CheckpointFacts,
  type ScopedCell,
  type SideUsage,
} from '../../../server/finops/campaign-measures'
import { priceFrontierMove, type CatalogEntry, type RateLineLite } from '../../../server/usage/insights'

const CATALOG: CatalogEntry[] = [
  { model_pattern: 'opus', tier: 'frontier', sort_order: 1 },
  { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 2 },
]
const OPUS = 'claude-opus-4'
const SONNET = 'claude-sonnet'

const card = (opusIn: number, sonnetIn: number): RateLineLite[] => [
  { unit: 'input', model: OPUS, unit_qty: 1_000_000, unit_cost_usd: opusIn },
  { unit: 'output', model: OPUS, unit_qty: 1_000_000, unit_cost_usd: opusIn * 5 },
  { unit: 'cache-read', model: OPUS, unit_qty: 1_000_000, unit_cost_usd: opusIn / 10 },
  { unit: 'input', model: SONNET, unit_qty: 1_000_000, unit_cost_usd: sonnetIn },
  { unit: 'output', model: SONNET, unit_qty: 1_000_000, unit_cost_usd: sonnetIn * 5 },
  { unit: 'cache-read', model: SONNET, unit_qty: 1_000_000, unit_cost_usd: sonnetIn / 10 },
]
const OLD_CARD = card(15, 4)
const NEW_CARD = card(15, 6)
const SCOPE = 'region-a|'
const OTHER_SCOPE = 'region-b|'

const gapOf = (lines: RateLineLite[]): number => {
  const move = priceFrontierMove([{ tool: 'claude-code', model: OPUS, cost_usd: 1 }], lines)
  return move.saving / move.pricedUsd
}

const cell = (day: string, over: Partial<ScopedCell>): ScopedCell => ({
  scope: SCOPE,
  day,
  tool: 'claude-code',
  model: OPUS,
  token_type: 'output',
  query_source: 'repl_main_thread',
  tokens: 1000,
  cost_usd: 1,
  ...over,
})

interface Habit {
  frontierUsd: number
  workhorseUsd: number
  subagentFrontierUsd: number
  subagentWorkhorseUsd: number
  inputTokens: number
  readTokens: number
  outputUsd: number
  inputUsd: number
}

const STEADY: Habit = {
  frontierUsd: 6,
  workhorseUsd: 4,
  subagentFrontierUsd: 3,
  subagentWorkhorseUsd: 1,
  inputTokens: 600,
  readTokens: 400,
  outputUsd: 2,
  inputUsd: 3,
}

function dayCells(day: string, h: Habit, people: number, scope = SCOPE): ScopedCell[] {
  const k = people
  return ([
    cell(day, { model: OPUS, token_type: 'cache-write', cost_usd: h.frontierUsd * k }),
    cell(day, { model: SONNET, token_type: 'cache-write', cost_usd: h.workhorseUsd * k }),
    cell(day, { model: OPUS, token_type: 'cache-write', query_source: 'agent:explore', cost_usd: h.subagentFrontierUsd * k }),
    cell(day, { model: SONNET, token_type: 'cache-write', query_source: 'agent:explore', cost_usd: h.subagentWorkhorseUsd * k }),
    cell(day, { model: SONNET, token_type: 'input', tokens: h.inputTokens * k, cost_usd: h.inputUsd * k }),
    cell(day, { model: SONNET, token_type: 'cache-read', tokens: h.readTokens * k, cost_usd: h.readTokens * k * 0.0003 }),
    cell(day, { model: SONNET, token_type: 'output', cost_usd: h.outputUsd * k }),
  ]).map((c) => ({ ...c, scope }))
}

function side(range: DayRange, people: (day: string) => number, habit: (day: string) => Habit, scope = SCOPE): SideUsage {
  const cells: ScopedCell[] = []
  const active = new Map<string, number>()
  for (const day of eachDay(range)) {
    const n = people(day)
    if (n <= 0) continue
    cells.push(...dayCells(day, habit(day), n, scope))
    active.set(day, n)
  }
  return { cells, activePeopleByDay: active }
}

const START = '2026-11-10'
const AFTER_DAY_90 = resolveServerClock(new Date('2027-02-20T08:00:00Z'))
const ref = (members: number, kind: AudienceKind = 'unit'): AudienceRef => ({ kind, id: null, name: 'Platform', members })

function facts(over: Partial<CampaignFacts> & { usage: CampaignFacts['usage'] }): CampaignFacts {
  const clock = over.clock ?? AFTER_DAY_90
  const w = campaignWindows(over.startDay ?? START, clock.settledThrough)
  const checkpoints = new Map<CheckpointDay, CheckpointFacts>()
  for (const c of w.checkpoints)
    if (c.reached)
      checkpoints.set(c.day, { linesByScope: new Map([[SCOPE, NEW_CARD]]), peopleChanged: { available: true, changed: 3, had: 4, audience: 10 } })
  return {
    lever: 'R1',
    measure: 'frontier-share',
    targetValue: 0.4,
    startDay: START,
    clock,
    audienceKind: 'unit',
    audience: ref(10),
    restMembers: 40,
    catalog: CATALOG,
    checkpoints,
    remaining: { range: { low: 5, high: 10 }, leverDay: clock.settledThrough },
    guardrail: {
      activePeopleWeeks: { baseline: 40, current: 20 },
      baselineDevelopers: 7,
    },
    ...over,
  }
}

const whole = (start = START, through = AFTER_DAY_90.settledThrough): DayRange => ({
  from: shiftUtcDay(start, -56),
  to: through,
})

describe('readWindow: shares are pooled over spend, cost divides by active person-days', () => {
  it('pools a share over the window spend, not as a mean of each person', () => {
    const big = [cell('2026-11-01', { model: OPUS, cost_usd: 90 }), cell('2026-11-01', { model: SONNET, cost_usd: 10 })]
    const small = [cell('2026-11-01', { model: OPUS, cost_usd: 10 }), cell('2026-11-01', { model: SONNET, cost_usd: 290 })]
    const r = readWindow('frontier-share', { cells: [...big, ...small], activePeopleByDay: new Map() }, { from: '2026-11-01', to: '2026-11-01' }, CATALOG)
    expect(r.value).toBeCloseTo(100 / 400, 10)
  })

  it('counts a $0 day as an active day, so it lowers the cost per active developer day', () => {
    const u: SideUsage = {
      cells: [cell('2026-11-01', { cost_usd: 100 }), cell('2026-11-02', { cost_usd: 0, tokens: 500 })],
      activePeopleByDay: new Map([['2026-11-01', 1], ['2026-11-02', 1]]),
    }
    expect(readWindow('cost-per-active-day', u, { from: '2026-11-01', to: '2026-11-02' }, CATALOG).value).toBe(50)
  })

  it('has no cost per active day when nobody was active, never zero', () => {
    const u: SideUsage = { cells: [], activePeopleByDay: new Map() }
    expect(readWindow('cost-per-active-day', u, { from: '2026-11-01', to: '2026-11-02' }, CATALOG).value).toBeNull()
    expect(readWindow('cache-reuse', u, { from: '2026-11-01', to: '2026-11-02' }, CATALOG).value).toBeNull()
  })

  it('reads no frontier share without a model catalog', () => {
    const u = side({ from: '2026-11-01', to: '2026-11-03' }, () => 3, () => STEADY)
    expect(readWindow('frontier-share', u, { from: '2026-11-01', to: '2026-11-03' }, []).value).toBeNull()
  })
})

describe('a growing team is not a failing campaign', () => {
  const grow = (day: string) => (day < START ? 5 : 10)
  const usage = { audience: side(whole(), grow, () => STEADY), rest: side(whole(), () => 30, () => STEADY) }

  it('keeps the spend per person: the after window spends twice the baseline per day', () => {
    const daily = (d: string) => usage.audience.cells.filter((c) => c.day === d).reduce((a, c) => a + c.cost_usd, 0)
    expect(daily('2026-12-10')).toBeCloseTo(2 * daily('2026-11-01'), 6)
  })

  for (const measure of CAMPAIGN_MEASURES) {
    it(`${measure}: 5 people before and 10 after with the same habits reads flat and avoids nothing`, () => {
      const r = buildCampaignResult(facts({ measure, usage }))
      for (const c of r.checkpoints) {
        expect(c.reached).toBe(true)
        expect(c.primary!.audience.after!).toBeCloseTo(c.primary!.audience.before!, 9)
        expect(c.avoidedUsdPerMonth === null || c.avoidedUsdPerMonth === 0).toBe(true)
        if (c.second) expect(c.second.audience.after!).toBeCloseTo(c.second.audience.before!, 9)
      }
      expect(r.guardrail.activeDevelopersPerWeek).toEqual({ before: 5, after: 10 })
    })
  }
})

describe('dollars avoided: only an improvement, priced at the checkpoint', () => {
  const improved = (h: Habit) => (day: string) => (day < START ? STEADY : h)
  const run = (measure: CampaignMeasure, h: Habit, lines = NEW_CARD) => {
    const usage = { audience: side(whole(), () => 4, improved(h)), rest: null }
    const f = facts({ measure, usage, restMembers: 2 })
    const checkpoints = new Map([...f.checkpoints].map(([d, c]) => [d, { ...c, linesByScope: new Map([[SCOPE, lines]]) }]))
    return buildCampaignResult({ ...f, checkpoints }).checkpoints[0]!
  }

  it('frontier share is priced on the rate card in force on the checkpoint day, not the baseline card', () => {
    const h = { ...STEADY, frontierUsd: 2, workhorseUsd: 8 }
    const c = run('frontier-share', h, NEW_CARD)
    const before = c.primary!.audience.before!
    const after = c.primary!.audience.after!
    const classified = 14 * 4 * (h.frontierUsd + h.workhorseUsd + h.subagentFrontierUsd + h.subagentWorkhorseUsd + h.inputUsd + h.outputUsd) + 14 * 4 * STEADY.readTokens * 0.0003
    expect(gapOf(NEW_CARD)).not.toBeCloseTo(gapOf(OLD_CARD), 3)
    expect(c.avoidedUsdPerMonth!).toBeCloseTo((before - after) * classified * gapOf(NEW_CARD) * MONTH_PER_WINDOW, 6)
    expect(run('frontier-share', h, OLD_CARD).avoidedUsdPerMonth!).toBeCloseTo((before - after) * classified * gapOf(OLD_CARD) * MONTH_PER_WINDOW, 6)
  })

  it('subagent frontier share reads subagent spend only', () => {
    const h = { ...STEADY, subagentFrontierUsd: 1, subagentWorkhorseUsd: 3 }
    const c = run('subagent-frontier-share', h)
    expect(c.primary!.audience.before!).toBeCloseTo(3 / 4, 9)
    expect(c.primary!.audience.after!).toBeCloseTo(1 / 4, 9)
    expect(c.avoidedUsdPerMonth!).toBeCloseTo(0.5 * (14 * 4 * 4) * gapOf(NEW_CARD) * MONTH_PER_WINDOW, 6)
  })

  it('a card whose lines price no frontier model of the audience prices nothing, however many lines it has', () => {
    const modelLess: RateLineLite[] = [
      { unit: 'input', model: null, unit_qty: 1_000_000, unit_cost_usd: 99 },
      { unit: 'output', model: SONNET, unit_qty: 1_000_000, unit_cost_usd: 30 },
    ]
    expect(run('frontier-share', { ...STEADY, frontierUsd: 1 }, modelLess).avoidedUsdPerMonth).toBeNull()
  })

  it('prices each pricing scope on its own card and sums them; a scope with no priced model adds nothing', () => {
    const h = { ...STEADY, frontierUsd: 2, workhorseUsd: 8 }
    const a = side(whole(), () => 4, improved(h), SCOPE)
    const b = side(whole(), () => 4, improved(h), OTHER_SCOPE)
    const audience: SideUsage = {
      cells: [...a.cells, ...b.cells],
      activePeopleByDay: new Map([...a.activePeopleByDay].map(([d, n]) => [d, n * 2])),
    }
    const w = campaignWindows(START, AFTER_DAY_90.settledThrough)
    const day30 = w.checkpoints[0]!.window
    const priceA = frontierSavingUsd('frontier-share', a, w.baseline, day30, CATALOG, new Map([[SCOPE, NEW_CARD]]))!
    const priceB = frontierSavingUsd('frontier-share', b, w.baseline, day30, CATALOG, new Map([[OTHER_SCOPE, OLD_CARD]]))!
    expect(priceA).not.toBeCloseTo(priceB, 3)
    const both = new Map([[SCOPE, NEW_CARD], [OTHER_SCOPE, OLD_CARD]])
    expect(frontierSavingUsd('frontier-share', audience, w.baseline, day30, CATALOG, both)).toBeCloseTo(priceA + priceB, 9)
    expect(frontierSavingUsd('frontier-share', audience, w.baseline, day30, CATALOG, new Map([[SCOPE, NEW_CARD]]))).toBeCloseTo(priceA, 9)
    expect(frontierSavingUsd('frontier-share', audience, w.baseline, day30, CATALOG, new Map())).toBeNull()
  })

  it('a scope that moved back onto the frontier model takes its loss off the others; only the total stops at zero', () => {
    const a = side(whole(), () => 4, improved({ ...STEADY, frontierUsd: 2, workhorseUsd: 8 }), SCOPE)
    const b = side(whole(), () => 4, improved({ ...STEADY, frontierUsd: 10, workhorseUsd: 0 }), OTHER_SCOPE)
    const audience: SideUsage = {
      cells: [...a.cells, ...b.cells],
      activePeopleByDay: new Map([...a.activePeopleByDay].map(([d, n]) => [d, n * 2])),
    }
    const w = campaignWindows(START, AFTER_DAY_90.settledThrough)
    const day30 = w.checkpoints[0]!.window
    const onA = (card: RateLineLite[]) => frontierSavingUsd('frontier-share', a, w.baseline, day30, CATALOG, new Map([[SCOPE, card]]))!
    expect(onA(NEW_CARD)).toBeGreaterThan(0)
    expect(frontierSavingUsd('frontier-share', audience, w.baseline, day30, CATALOG, new Map([[SCOPE, NEW_CARD], [OTHER_SCOPE, OLD_CARD]]))).toBe(0)
    const net = frontierSavingUsd('frontier-share', audience, w.baseline, day30, CATALOG, new Map([[SCOPE, OLD_CARD], [OTHER_SCOPE, NEW_CARD]]))!
    expect(net).toBeGreaterThan(0)
    expect(net).toBeLessThan(onA(OLD_CARD))
  })

  it('cache reuse is priced by the gap between the input and cache-read rate actually paid', () => {
    const h = { ...STEADY, inputTokens: 200, readTokens: 800, inputUsd: 1 }
    const c = run('cache-reuse', h)
    expect(c.primary!.audience.before!).toBeCloseTo(0.4, 9)
    expect(c.primary!.audience.after!).toBeCloseTo(0.8, 9)
    const prompt = 14 * 4 * 1000
    const perToken = 1 / 200 - 0.0003
    expect(c.avoidedUsdPerMonth!).toBeCloseTo(0.4 * prompt * perToken * MONTH_PER_WINDOW, 6)
  })

  it('output share is priced on the own-conversation spend', () => {
    const h = { ...STEADY, outputUsd: 1 }
    const c = run('output-share', h)
    const base = (x: Habit) => x.frontierUsd + x.workhorseUsd + x.inputUsd + x.readTokens * 0.0003 + x.outputUsd
    expect(c.primary!.audience.before!).toBeCloseTo(STEADY.outputUsd / base(STEADY), 9)
    const gain = c.primary!.audience.before! - c.primary!.audience.after!
    expect(c.avoidedUsdPerMonth!).toBeCloseTo(gain * 14 * 4 * base(h) * MONTH_PER_WINDOW, 6)
  })

  it('cost per active day is the drop per day times the active person-days of the checkpoint window', () => {
    const h = { ...STEADY, frontierUsd: 1 }
    const c = run('cost-per-active-day', h)
    expect(c.primary!.audience.before! - c.primary!.audience.after!).toBeCloseTo(5, 9)
    expect(c.avoidedUsdPerMonth!).toBeCloseTo(5 * 14 * 4 * MONTH_PER_WINDOW, 6)
  })

  it('a measure that got worse avoids nothing, never a negative amount', () => {
    const c = run('frontier-share', { ...STEADY, frontierUsd: 20 })
    expect(c.primary!.audience.after!).toBeGreaterThan(c.primary!.audience.before!)
    expect(c.avoidedUsdPerMonth).toBe(0)
  })

  it('a frontier share with no rate card in force is not priced', () => {
    expect(run('frontier-share', { ...STEADY, frontierUsd: 1 }, []).avoidedUsdPerMonth).toBeNull()
  })

  it('avoidedUsdPerMonth is unknown when either side is unknown', () => {
    expect(avoidedUsdPerMonth('cache-reuse', null, { value: 0.5, savingPerUnit: 10 })).toBeNull()
    expect(avoidedUsdPerMonth('cache-reuse', 0.4, { value: null, savingPerUnit: null })).toBeNull()
  })

  it('targetMet follows the direction that is better', () => {
    expect(targetMet('frontier-share', 0.39, 0.4)).toBe(true)
    expect(targetMet('frontier-share', 0.41, 0.4)).toBe(false)
    expect(targetMet('cache-reuse', 0.6, 0.5)).toBe(true)
    expect(targetMet('cache-reuse', null, 0.5)).toBeNull()
  })
})

describe('reference line and guardrail', () => {
  const usage = { audience: side(whole(), () => 4, () => STEADY), rest: side(whole(), () => 6, () => STEADY) }

  it('shows the rest of the organisation only for a part of it with at least 5 others', () => {
    expect(showsReference('organisation', 100)).toBe(false)
    expect(showsReference('unit', 4)).toBe(false)
    expect(showsReference('unit', 5)).toBe(true)
    expect(buildCampaignResult(facts({ usage, restMembers: 4 })).reference).toBeNull()
    const r = buildCampaignResult(facts({ usage, restMembers: 6 }))
    expect(r.reference).toEqual({ name: 'Rest of the organisation', members: 6 })
    expect(r.checkpoints[0]!.primary!.rest).not.toBeNull()
    expect(r.series.primary.points[0]!.rest).not.toBeNull()
  })

  it('carries the baseline developer count, so a small audience reads below 5 and the page can call it too small to judge', () => {
    const small = buildCampaignResult(facts({ usage, guardrail: { activePeopleWeeks: { baseline: 24, current: 6 }, baselineDevelopers: 3 } }))
    expect(small.guardrail.baselineDevelopers).toBe(3)
    expect(small.guardrail.baselineDevelopers).toBeLessThan(5)
    expect(buildCampaignResult(facts({ usage })).guardrail.baselineDevelopers).toBe(7)
  })

  it('has no baseline developer count, never zero, before the baseline is complete or when it was not read', () => {
    const early = resolveServerClock(new Date('2026-11-05T03:00:00Z'))
    expect(buildCampaignResult(facts({ usage, clock: early })).guardrail.baselineDevelopers).toBeNull()
    const unread = buildCampaignResult(
      facts({ usage, guardrail: { activePeopleWeeks: { baseline: null, current: null }, baselineDevelopers: null } }),
    )
    expect(unread.guardrail.baselineDevelopers).toBeNull()
  })

  it('draws the chart only through the last settled day', () => {
    const clock = resolveServerClock(new Date('2026-12-18T03:00:00Z'))
    const r = buildCampaignResult(facts({ usage, clock }))
    expect(r.series.primary.points.at(-1)!.day).toBe('2026-12-17')
    expect(r.series.primary.points[0]!.day).toBe('2026-09-15')
    expect(r.current!.window).toEqual({ from: '2026-12-04', to: '2026-12-17' })
  })
})

describe('fail closed: an audience that is gone or empty is unknown, never zero', () => {
  const usage = { audience: side(whole(), () => 4, () => STEADY), rest: null }

  for (const [label, audience] of [
    ['no longer resolves', null],
    ['holds nobody', ref(0)],
  ] as const) {
    it(`an audience that ${label} gives null figures`, () => {
      const r = buildCampaignResult(facts({ usage, audience }))
      if (audience === null) expect(r.audience).toMatchObject({ name: AUDIENCE_NOT_FOUND, gone: true })
      else expect(r.audience.gone).toBeUndefined()
      expect(r.baseline.primary).toEqual({ audience: null, rest: null })
      expect(r.current).toBeNull()
      expect(r.series.primary.points).toEqual([])
      expect(r.remainingPotential).toBeNull()
      expect(r.guardrail).toEqual({
        window: null,
        activeDevelopersPerWeek: { before: null, after: null },
        baselineDevelopers: null,
      })
      for (const c of r.checkpoints) {
        expect(c.reached).toBe(true)
        expect([c.primary, c.second, c.targetMet, c.avoidedUsdPerMonth, c.peopleChanged]).toEqual([null, null, null, null, null])
      }
    })
  }
})

describe('state table: audience kind x start past/today/future x checkpoints reached', () => {
  const cases: { label: string; start: string; now: string; reached: number }[] = [
    { label: 'future start', start: '2027-01-10', now: '2026-12-18T05:00:00Z', reached: 0 },
    { label: 'starts today', start: '2026-12-18', now: '2026-12-18T05:00:00Z', reached: 0 },
    { label: 'past, none reached', start: '2026-12-01', now: '2026-12-18T05:00:00Z', reached: 0 },
    { label: 'past, day 30 reached', start: '2026-11-10', now: '2026-12-18T05:00:00Z', reached: 1 },
    { label: 'past, day 60 reached', start: '2026-10-10', now: '2026-12-18T05:00:00Z', reached: 2 },
    { label: 'past, day 90 reached', start: '2026-09-10', now: '2026-12-18T05:00:00Z', reached: 3 },
  ]
  for (const kind of AUDIENCE_KINDS)
    for (const c of cases)
      it(`${kind}, ${c.label}`, () => {
        const clock = resolveServerClock(new Date(c.now))
        const range = whole(c.start, clock.settledThrough)
        const usage = { audience: side(range, () => 6, () => STEADY), rest: side(range, () => 20, () => STEADY) }
        const r = buildCampaignResult(
          facts({ usage, clock, startDay: c.start, audienceKind: kind, audience: ref(6, kind), restMembers: kind === 'organisation' ? null : 20 }),
        )
        const started = c.start <= clock.settledThrough
        expect(r.checkpoints.filter((k) => k.reached)).toHaveLength(c.reached)
        for (const k of r.checkpoints) {
          if (k.reached) {
            expect(k.primary!.audience.after).not.toBeNull()
            expect(k.avoidedUsdPerMonth).not.toBeNull()
            expect(k.peopleChanged).not.toBeNull()
          } else expect([k.primary, k.second, k.targetMet, k.avoidedUsdPerMonth, k.peopleChanged]).toEqual([null, null, null, null, null])
        }
        const baselineComplete = c.start <= clock.today
        expect(r.baseline.primary.audience === null).toBe(!baselineComplete)
        expect(r.reference === null).toBe(kind === 'organisation')
        expect(r.current === null).toBe(!started || currentWindow(r.windows) === null)
        expect(r.guardrail.activeDevelopersPerWeek.before === null).toBe(!baselineComplete)
        expect(r.guardrail.activeDevelopersPerWeek.after === null).toBe(r.current === null)
        expect(r.series.primary.points.at(-1)!.day).toBe(r.windows.shownThrough)
      })
})
