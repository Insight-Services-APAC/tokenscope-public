import { describe, expect, it } from 'vitest'
import { HABIT_DEFINITIONS, PRACTICE_HABITS, PRACTICE_MIN_JUDGED, PRACTICE_TOOLS, type PracticeCell, type PracticeHabit, type PracticeTool } from '../../../shared/finops/practice'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import { THRESHOLDS, type CatalogEntry } from '../../../server/usage/insights'
import type { PersonHabitUse } from '../../../server/usage/spend'
import { PRACTICE_DATA } from '../../../shared/usage/provider-capabilities'
import { addPerson, emptyPoint, HABIT_RULES, readPracticePoint, regionOf, sumRegions, type PracticePoint } from '../../../server/finops/practice-measures'
import { daysDue, neededDays, trendSundays, type StoredPracticeDay } from '../../../server/finops/practice-store'
import { practiceBody } from '../../../server/finops/practice'
import { PRACTICE_CSV_COLUMNS, practiceCsv } from '../../../server/finops/practice-csv'
import { leverWindow } from '../../../server/finops/snapshot'

const catalog: CatalogEntry[] = [
  { model_pattern: 'opus', tier: 'frontier', sort_order: 1 },
  { model_pattern: 'haiku', tier: 'lightweight', sort_order: 2 },
]
const NORTH = '9a1e0000-0000-4000-8000-000000000001'
const SOUTH = '9a1e0000-0000-4000-8000-000000000002'

type Cell = [tool: string, model: string, tokenType: string, tokens: number, usd: number, source?: string]
const use = (cells: Cell[], signals: [tool: string, name: string, avg: number, max?: number, count?: number][] = [], firstDay = '2026-11-25'): PersonHabitUse => ({
  activeDays: 4,
  unpricedTools: [],
  cells: cells.map(([tool, model, token_type, tokens, cost_usd, source]) => ({
    day: firstDay, firstDay, tool, model, token_type, tokens, cost_usd, query_source: source ?? 'repl_main_thread',
  })),
  signals: signals.map(([tool, signal_name, avg, max, count = 20]) => ({
    tool, signal_name, sample_count: count, sum_value: avg * count, min_value: 0, max_value: max ?? avg, firstDay,
  })),
})
const one = (u: PersonHabitUse, tool: PracticeTool, habit: PracticeHabit) => {
  const p = emptyPoint()
  addPerson(p, NORTH, u, catalog)
  const { judged, showing } = regionOf(p, NORTH).tools[tool].habits[habit]
  return [judged, showing]
}

describe('judging one person on a habit', () => {
  const M = 1_000_000
  const cases: [PracticeHabit, PracticeTool, string, PersonHabitUse, number[]][] = [
    ['model-routing', 'claude-code', 'under the minimum spend', use([['claude-code', 'opus', 'output', 1, 49]]), [0, 0]],
    ['model-routing', 'claude-code', 'mostly unknown models', use([['claude-code', 'opus', 'output', 1, 20], ['claude-code', 'mystery', 'output', 1, 40]]), [0, 0]],
    ['model-routing', 'claude-code', 'exactly 80% frontier', use([['claude-code', 'opus', 'output', 1, 40], ['claude-code', 'haiku', 'output', 1, 10]]), [1, 0]],
    ['model-routing', 'claude-code', 'over 80% frontier', use([['claude-code', 'opus', 'output', 1, 41], ['claude-code', 'haiku', 'output', 1, 10]]), [1, 1]],
    ['subagent-model', 'claude-code', 'subagents half on frontier', use([['claude-code', 'opus', 'output', 1, 10, 'agent:custom'], ['claude-code', 'haiku', 'output', 1, 10, 'agent:custom']]), [1, 1]],
    ['subagent-model', 'claude-code', 'no subagent spend', use([['claude-code', 'opus', 'output', 1, 100]]), [0, 0]],
    ['cache-reuse', 'codex', 'a quarter read from cache', use([['codex', 'gpt-x', 'input', 1.5 * M, 1], ['codex', 'gpt-x', 'cache-read', 0.5 * M, 1]]), [1, 0]],
    ['cache-reuse', 'codex', 'nothing read from cache', use([['codex', 'gpt-x', 'input', 2 * M, 1]]), [1, 1]],
    ['cache-churn', 'claude-code', 'writes 1.5 times reads', use([['claude-code', 'opus', 'cache-write', 3 * M, 1], ['claude-code', 'opus', 'cache-read', 2 * M, 1]]), [1, 0]],
    ['cache-churn', 'claude-code', 'writes over 1.5 times reads', use([['claude-code', 'opus', 'cache-write', 3.1 * M, 1], ['claude-code', 'opus', 'cache-read', 2 * M, 1]]), [1, 1]],
    ['output-heavy', 'claude-code', '35% on output, subagents left out', use([['claude-code', 'opus', 'output', 1, 35], ['claude-code', 'opus', 'input', 1, 65], ['claude-code', 'opus', 'input', 1, 900, 'agent:custom']]), [1, 1]],
    ['output-heavy', 'claude-code', 'under 35% on output', use([['claude-code', 'opus', 'output', 1, 34], ['claude-code', 'opus', 'input', 1, 66]]), [1, 0]],
    ['context-full', 'copilot-interactive', 'full on average and at the peak', use([['copilot-cli', 'gpt-x', 'input', 1, 1]], [['copilot-cli', 'ctx_pct', 60, 90]]), [1, 1]],
    ['context-full', 'copilot-interactive', 'too few readings', use([['copilot-cli', 'gpt-x', 'input', 1, 1]], [['copilot-cli', 'ctx_pct', 60, 90, 19]]), [0, 0]],
    ['tool-surface', 'copilot-interactive', 'six MCP servers', use([['copilot-cli', 'gpt-x', 'input', 1, 1]], [['copilot-cli', 'mcp_count', 6]]), [1, 1]],
    ['long-tasks', 'copilot-interactive', 'seven turns', use([['copilot-cli', 'gpt-x', 'input', 1, 1]], [['copilot-cli', 'turn_count', 7]]), [1, 0]],
    ['long-tasks', 'copilot-interactive', 'eight turns', use([['copilot-cli', 'gpt-x', 'input', 1, 1]], [['copilot-cli', 'turn_count', 8]]), [1, 1]],
  ]
  it.each(cases)('%s in %s: %s', (habit, tool, _what, u, expected) => {
    expect(one(u, tool, habit)).toEqual(expected)
  })

  it("keeps one tool's use out of another's cell", () => {
    const u = use([['claude-code', 'opus', 'output', 1, 100], ['copilot-cli', 'gpt-x', 'input', 1, 1]], [['claude-code', 'turn_count', 20]])
    expect(one(u, 'copilot-interactive', 'long-tasks')).toEqual([0, 0])
    expect(one(u, 'copilot-interactive', 'model-routing')).toEqual([0, 0])
    expect(one(u, 'claude-code', 'model-routing')).toEqual([1, 1])
  })

  it('judges nobody on a dollar habit in a tool where some of their usage has no price', () => {
    const cells: Cell[] = [['codex', 'opus', 'output', 1, 100], ['codex', 'opus', 'input', 3_000_000, 1]]
    const u = use(cells)
    expect(one(u, 'codex', 'model-routing')).toEqual([1, 1])
    const gap = { ...u, unpricedTools: ['codex'] }
    expect(one(gap, 'codex', 'model-routing')).toEqual([0, 0])
    expect(one(gap, 'codex', 'cache-reuse'), 'a token habit is still judged').toEqual([1, 1])
    expect(one({ ...use([['claude-code', 'opus', 'output', 1, 100]]), unpricedTools: ['codex'] }, 'claude-code', 'model-routing'), 'another tool').toEqual([1, 1])
  })

  it('counts only the people with prompt tokens for the cache hit rate', () => {
    const p = emptyPoint()
    for (let i = 0; i < 4; i++) addPerson(p, NORTH, use([['codex', 'opus', 'output', 0, 5]]), catalog)
    addPerson(p, NORTH, use([['codex', 'opus', 'input', 100, 5]]), catalog)
    expect(regionOf(p, NORTH).tools.codex).toMatchObject({ active: 5, promptPeople: 1 })
  })

  it('counts a person whose only usage has no tokens and no price', () => {
    const p = emptyPoint()
    addPerson(p, NORTH, { activeDays: 1, cells: [], signals: [], unpricedTools: ['codex'] }, catalog)
    expect(regionOf(p, NORTH)).toMatchObject({ people: 1, activeDays: 1, unpricedPeople: 1 })
    expect(regionOf(p, NORTH).tools.codex).toMatchObject({ active: 1, promptPeople: 0 })
    expect(regionOf(p, NORTH).tools['claude-code'].active).toBe(0)
  })

  it('counts no one without a day of use', () => {
    const p = emptyPoint()
    addPerson(p, NORTH, { activeDays: 0, cells: [], signals: [], unpricedTools: [] }, catalog)
    expect(sumRegions(p, null).people).toBe(0)
  })
})

describe('the words on a row', () => {
  it('quote the limits the rules use', () => {
    const says = (habit: PracticeHabit, ...parts: string[]) => {
      const d = HABIT_DEFINITIONS[habit]
      for (const p of parts) expect(`${d.name} | ${d.enoughUse}`, habit).toContain(p)
    }
    const pct = (v: number) => `${Math.round(v * 100)}%`
    says('model-routing', `More than ${pct(THRESHOLDS.FRONTIER_MIN_SHARE)}`, `$${THRESHOLDS.FRONTIER_MIN_SPEND_USD}`)
    says('subagent-model', 'Most', `$${THRESHOLDS.SUBAGENT_MIN_SPEND_USD}`)
    expect(THRESHOLDS.SUBAGENT_FRONTIER_MIN_SHARE).toBe(0.5)
    says('context-full', `${THRESHOLDS.CTX_SATURATION_AVG_PCT}%`, `${THRESHOLDS.CTX_SATURATION_MAX_PCT}%`, `${THRESHOLDS.SIGNAL_MIN_SAMPLES} readings`)
    says('cache-churn', `${THRESHOLDS.CACHE_CHURN_WRITE_OVER_READ} times`, `${THRESHOLDS.CACHE_CHURN_MIN_CACHE_TOKENS / 1_000_000} million`)
    says('cache-reuse', `Under ${pct(THRESHOLDS.CACHE_HIT_MIN_RATIO)}`, `${THRESHOLDS.CACHE_HIT_MIN_PROMPT_TOKENS / 1_000_000} million`)
    says('output-heavy', `${pct(THRESHOLDS.OUTPUT_HEAVY_MIN_SHARE)} or more`, `$${THRESHOLDS.OUTPUT_HEAVY_MIN_SPEND_USD}`)
    expect([THRESHOLDS.TOOL_BLOAT_AVG_MCP, THRESHOLDS.TOOL_BLOAT_AVG_TOOLS]).toEqual([6, 30])
    says('tool-surface', 'Six or more MCP servers', '30 or more tools', `${THRESHOLDS.SIGNAL_MIN_SAMPLES} readings`)
    says('long-tasks', `${THRESHOLDS.TURN_CHURN_AVG} or more turns`, `${THRESHOLDS.SIGNAL_MIN_SAMPLES} tasks`)
  })

  it('give every cell a source or say what is missing, and every habit a rule', () => {
    for (const habit of PRACTICE_HABITS) {
      expect(HABIT_RULES[habit], habit).toBeDefined()
      for (const tool of PRACTICE_TOOLS) {
        const d = PRACTICE_DATA[tool][habit]
        expect(('source' in d ? d.source : d.missing).length, `${habit} ${tool}`).toBeGreaterThan(5)
      }
    }
  })
})

const clock = resolveServerClock(new Date('2026-12-23T01:00:00Z'))

describe('the days worked out', () => {
  it('are the last settled day and thirteen Sundays, the running week left out', () => {
    const sundays = trendSundays(clock.today)
    expect(sundays).toHaveLength(13)
    expect([sundays[0], sundays[12]]).toEqual(['2026-09-27', '2026-12-20'])
    expect(neededDays(clock)).toHaveLength(14)
    expect(trendSundays('2027-01-04')[12]).toBe('2027-01-03')
    expect(neededDays(resolveServerClock(new Date('2027-01-04T00:30:00Z')))).toHaveLength(13)
  })

  const stored = (day: string, computedDay: string, point: PracticePoint | null = emptyPoint()): StoredPracticeDay => ({ day, computedDay, point })
  const everyDay = '0001-01-01'

  it('come newest first, and a whole set is due once', () => {
    expect(daysDue(clock, [], everyDay).slice(0, 2)).toEqual(['2026-12-22', '2026-12-20'])
    expect(daysDue(clock, neededDays(clock).map((d) => stored(d, clock.today)), everyDay)).toEqual([])
  })

  it('a body that cannot be read is due again', () => {
    const rows = neededDays(clock).map((d) => stored(d, clock.today, d === '2026-11-01' ? null : emptyPoint()))
    expect(daysDue(clock, rows, everyDay)).toEqual(['2026-11-01'])
  })

  it('a week is worked out once more after late usage has had eight days', () => {
    const rows = neededDays(clock).map((d) => stored(d, d === '2026-12-13' ? '2026-12-14' : clock.today))
    expect(daysDue(clock, rows, everyDay)).toEqual(['2026-12-13'])
    expect(daysDue(resolveServerClock(new Date('2026-12-20T01:00:00Z')), [stored('2026-12-13', '2026-12-14')], everyDay)).not.toContain('2026-12-13')
  })

  it('wait for the days whose Copilot counts are not corrected yet', () => {
    expect(daysDue(clock, [], null)).toEqual([])
    expect(daysDue(clock, [], leverWindow('2026-12-20').firstDay)).toEqual(['2026-12-22', '2026-12-20'])
  })
})

function pointOf(weekFirst: string, showing: number, judged: number, region = NORTH): PracticePoint {
  const p = emptyPoint()
  const r = regionOf(p, region)
  Object.assign(r, { people: 10, spendUsd: 200, activeDays: 20, classifiedUsd: 100, frontierUsd: 60, classifiedPeople: 10 })
  Object.assign(r.tools['claude-code'], { active: 10, anyUse: 12, promptPeople: 10, promptTokens: 100, cacheReadTokens: 61, first: weekFirst })
  r.tools['claude-code'].habits['model-routing'] = { judged, showing, first: weekFirst }
  return p
}
const bodyOf = (day: PracticePoint | null, weeks: Record<string, PracticePoint>, regionId: string | null = null) =>
  practiceBody({ clock, regionId, regions: [{ id: NORTH, name: 'North' }, { id: SOUTH, name: 'South, "coast"' }], day: day ? { day: '2026-12-22', point: day } : null, byWeek: new Map(Object.entries(weeks)) })
const cellOf = (b: ReturnType<typeof bodyOf>, key: string, tool: PracticeTool = 'claude-code') => b.rows.find((r) => r.key === key)!.cells[tool]
type Share = Extract<PracticeCell, { kind: 'share' }>

describe('the page', () => {
  const sundays = trendSundays(clock.today)
  const full = Object.fromEntries(sundays.map((w, i) => [w, pointOf(leverWindow(w).firstDay, 20 - i, 40)]))

  it('gives the share of the people judged, the counts beside it, and the change over the trend', () => {
    const c = cellOf(bodyOf(pointOf('2026-11-25', 9, 20), full), 'model-routing') as Share
    expect(c).toMatchObject({ kind: 'share', state: 'ok', value: 0.45, showing: 9, judged: 20, active: 10 })
    expect(c.points).toHaveLength(13)
    expect(c.change?.by).toBeCloseTo(0.45 - 20 / 40, 10)
    expect(c.change?.sinceWeek).toBe('2026-09-27')
  })

  it('gives no percentage for fewer than five people, in the figure or in the trend', () => {
    expect(PRACTICE_MIN_JUDGED).toBe(5)
    const few = cellOf(bodyOf(pointOf('2026-11-25', 4, 4), { ...full, '2026-12-20': pointOf('2026-11-23', 4, 4) }), 'model-routing') as Share
    expect(few).toMatchObject({ state: 'too-few', value: null, showing: null, judged: 4, change: null })
    expect(few.points[12]).toBeNull()
    expect(cellOf(bodyOf(pointOf('2026-11-25', 0, 0), full), 'model-routing')).toMatchObject({ state: 'nobody', value: null })
  })

  it('starts the trend with the first week the tool was in use for all of its 28 days', () => {
    const start = '2026-11-02'
    const late = Object.fromEntries(
      sundays.map((w) => [w, w < start ? emptyPoint() : pointOf(leverWindow(w).firstDay > start ? leverWindow(w).firstDay : start, 10, 40)]),
    )
    const c = cellOf(bodyOf(pointOf('2026-11-25', 10, 40), late), 'model-routing') as Share
    expect(sundays[c.points.findIndex((p) => p !== null)]).toBe('2026-11-29')
    expect(c.change?.sinceWeek).toBe('2026-11-29')
  })

  it('starts the trend of a region with its own first day, not with the organisation\'s', () => {
    const weeks = Object.fromEntries(sundays.map((w) => {
      const p = pointOf(leverWindow(w).firstDay, 10, 40)
      if (w >= '2026-12-06') p.regions[SOUTH] = pointOf('2026-12-03', 5, 10, SOUTH).regions[SOUTH]!
      return [w, p]
    }))
    const now = pointOf('2026-11-25', 10, 40)
    now.regions[SOUTH] = pointOf('2026-12-03', 5, 10, SOUTH).regions[SOUTH]!
    const south = bodyOf(now, weeks, SOUTH)
    expect(south.tools[0]!.firstDay).toBe('2026-12-03')
    expect((cellOf(south, 'model-routing') as Share).points.every((p) => p === null)).toBe(true)
    expect(bodyOf(now, weeks).tools[0]!.firstDay).toBeNull()
    expect(bodyOf(now, weeks, '9a1e0000-0000-4000-8000-000000000009').tools[0]!.firstDay).toBeNull()
  })

  it('names the first day of a tool only while its 28 days are not full', () => {
    const at = (first: string) => bodyOf(pointOf(first, 1, 40), {}).tools[0]!.firstDay
    expect(at('2026-12-10')).toBe('2026-12-10')
    expect(at(shiftUtcDay(leverWindow('2026-12-22').firstDay, 2))).toBeNull()
  })

  it('adds the regions up for the organisation and keeps one region to its own people', () => {
    const p = pointOf('2026-11-25', 9, 20)
    p.regions[SOUTH] = pointOf('2026-11-25', 1, 20, SOUTH).regions[SOUTH]!
    p.regions.none = pointOf('2026-11-25', 0, 10).regions[NORTH]!
    expect(cellOf(bodyOf(p, {}), 'model-routing')).toMatchObject({ judged: 50, showing: 10, active: 30 })
    expect(cellOf(bodyOf(p, {}, SOUTH), 'model-routing')).toMatchObject({ judged: 20, showing: 1, active: 10 })
    expect(bodyOf(p, {})).toMatchObject({ activeDevelopers: 30, costPerDevDay: { value: 10 }, frontierShare: { value: 0.6 } })
  })

  it('gives a cost with a missing price as a floor and never compares it', () => {
    const now = pointOf('2026-11-25', 9, 20)
    Object.assign(regionOf(now, NORTH), { spendUsd: 200.19, unpricedPeople: 1 })
    expect(bodyOf(now, full).costPerDevDay).toMatchObject({ value: 10, lowerBound: true, change: null })
    expect(practiceCsv(bodyOf(now, full))).toContain('At least: some usage has no price')
    regionOf(now, NORTH).spendUsd = 0
    expect(bodyOf(now, full).costPerDevDay).toMatchObject({ value: null, lowerBound: true })
    const gapWeek = structuredClone(full)
    regionOf(gapWeek['2026-09-27']!, NORTH).unpricedPeople = 1
    const priced = bodyOf(pointOf('2026-11-25', 9, 20), gapWeek).costPerDevDay
    expect(priced.points[0], 'a week with a gap is not drawn').toBeNull()
    expect(priced).toMatchObject({ lowerBound: false, change: { sinceWeek: '2026-10-04' } })
  })

  it('gives no cache hit rate and no frontier share for fewer than five people', () => {
    const now = pointOf('2026-11-25', 9, 20)
    expect(cellOf(bodyOf(now, full), 'cache-hit-rate')).toMatchObject({ value: 0.61, tooFew: false })
    regionOf(now, NORTH).classifiedPeople = 4
    regionOf(now, NORTH).tools['claude-code'].promptPeople = 4
    const few = bodyOf(now, full)
    expect(few.frontierShare).toMatchObject({ value: null, change: null })
    expect(cellOf(few, 'cache-hit-rate')).toMatchObject({ value: null, tooFew: true, change: null })
    expect(cellOf(few, 'cache-hit-rate', 'codex')).toMatchObject({ value: null, tooFew: false })
  })

  it('says how many weeks are still to come, and shows nothing before the first run', () => {
    expect(bodyOf(pointOf('2026-11-25', 1, 40), { '2026-12-20': emptyPoint() }).weeksPending).toBe(12)
    const none = bodyOf(null, {})
    expect(none.clock).toMatchObject({ day: null, windowStart: null })
    expect(none.costPerDevDay.value).toBeNull()
  })

  it('never fills a cell the tool gives no data for', () => {
    const p = pointOf('2026-11-25', 1, 40)
    regionOf(p, NORTH).tools['claude-code'].habits['long-tasks'] = { judged: 30, showing: 30, first: '2026-11-25' }
    expect(cellOf(bodyOf(p, {}), 'long-tasks')).toMatchObject({ kind: 'missing' })
  })

  it('exports no count of the people showing a habit when too few are judged, and never calls an unknown region the organisation', () => {
    const csv = practiceCsv(bodyOf(pointOf('2026-11-25', 1, 1), {}, NORTH))
    expect(csv).toContain('More than 80% of spend is on frontier models,,,1,10,')
    expect(practiceCsv(bodyOf(pointOf('2026-11-25', 1, 1), {}, '9a1e0000-0000-4000-8000-000000000009'))).not.toContain('Whole organisation')
  })

  it('exports every cell, the ones without a figure included', () => {
    const lines = practiceCsv(bodyOf(pointOf('2026-11-25', 9, 20), full, SOUTH)).trimEnd().split('\n')
    expect(lines[0]).toBe(PRACTICE_CSV_COLUMNS.join(','))
    const latest = lines.filter((l) => l.startsWith('2026-11-25,2026-12-22,'))
    expect(latest).toHaveLength(3 + 9 * 3)
    expect(lines[1]).toContain('"South, ""coast"""')
    expect(latest.filter((l) => l.includes('Not collected by TokenScope'))).toHaveLength(11)
    const north = practiceCsv(bodyOf(pointOf('2026-11-25', 9, 20), full, NORTH))
    expect(north).toContain('North,Claude Code,More than 80% of spend is on frontier models,0.4500,9,20,10,')
    expect(north).toContain('2026-08-31,2026-09-27,North,Claude Code,More than 80% of spend is on frontier models,0.5000,')
  })
})

describe('the stored body', () => {
  it('is read back whole, and refused when anything is missing', () => {
    const p = pointOf('2026-11-25', 9, 20)
    expect(readPracticePoint(JSON.parse(JSON.stringify(p)))).toEqual(p)
    const broken = JSON.parse(JSON.stringify(p)) as { regions: Record<string, { tools: Record<string, unknown> }> }
    delete broken.regions[NORTH]!.tools.codex
    expect(readPracticePoint(broken)).toBeNull()
    expect(readPracticePoint({})).toBeNull()
  })
})
