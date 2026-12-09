import { describe, it, expect } from 'vitest'
import { buildPathMonths, foldEnding, settledMonths, trailingMonths } from '../../../server/ai-budget/unit-project-path'
import { endingLead, followsText, monthPercents, pathSentence, type PathMonth } from '../../../shared/ai-budget/unit-project-path'
import { resolveServerClock } from '../../../shared/reports/clock'

const clock = resolveServerClock(new Date('2026-12-08T10:00:00Z'))

describe('months', () => {
  it('the three settled months before the current one, by the server clock', () => {
    expect(trailingMonths(clock, 3)).toEqual(['2026-09', '2026-10', '2026-11'])
  })

  it('usage a month leaves out a month whose last day has not settled', () => {
    expect(settledMonths({ ...clock, settledThrough: '2026-11-30' }, 3)).toEqual(['2026-09', '2026-10', '2026-11'])
    expect(settledMonths({ ...clock, today: '2026-12-01', settledThrough: '2026-11-29' }, 3)).toEqual(['2026-08', '2026-09', '2026-10'])
  })
})

describe('foldEnding', () => {
  const usage = [
    { projectId: 'a', name: 'Atlas', endsOn: '2026-12-31', teammateId: 't1', usd: 300 },
    { projectId: 'a', name: 'Atlas', endsOn: '2026-12-31', teammateId: 't2', usd: 600 },
    { projectId: 'h', name: 'Harbour', endsOn: '2026-12-19', teammateId: 't2', usd: 90 },
    { projectId: 'k', name: 'Kite', endsOn: '2027-01-07', teammateId: null, usd: 0 },
  ]
  it('takes the mean of three months, counts each person once overall, and orders by end day', () => {
    const f = foldEnding(usage, [])
    expect(f.projects.map((p) => p.name)).toEqual(['Harbour', 'Atlas', 'Kite'])
    expect(f.projects.find((p) => p.projectId === 'a')).toMatchObject({ usageMonthlyUsd: 300, people: 2, followPeople: 0 })
    expect(f.totalMonthlyUsd).toBe(330)
    expect(f.totalPeople).toBe(2)
  })
  it('counts only people on the ending project who are placed on another running project, naming the biggest', () => {
    const f = foldEnding(usage, [
      { projectId: 'a', teammateId: 't1', followId: 'p2', followName: 'Atlas Phase 2' },
      { projectId: 'a', teammateId: 't2', followId: 'p2', followName: 'Atlas Phase 2' },
      { projectId: 'a', teammateId: 't1', followId: 'p3', followName: 'Other' },
      { projectId: 'a', teammateId: 'stranger', followId: 'p4', followName: 'Not on Atlas' },
    ])
    const a = f.projects.find((p) => p.projectId === 'a')!
    expect(a).toMatchObject({ followPeople: 2, followName: 'Atlas Phase 2', followOthers: 1 })
    expect(followsText(a)).toBe('2 people are also on Atlas Phase 2 and 1 other project')
    expect(followsText(f.projects.find((p) => p.projectId === 'k')!)).toBe('Nothing set')
  })
  it('credits the named project only with its own people when followers split', () => {
    const f = foldEnding(usage, [
      { projectId: 'a', teammateId: 't1', followId: 'p2', followName: 'Atlas Phase 2' },
      { projectId: 'a', teammateId: 't2', followId: 'p3', followName: 'Other' },
    ])
    const a = f.projects.find((p) => p.projectId === 'a')!
    expect(a).toMatchObject({ followPeople: 2, followNamePeople: 1, followOthers: 1 })
    expect(followsText(a)).toBe('1 person is also on Atlas Phase 2, and 1 more person on 1 other project')
  })
  it('words the lead from the last end day', () => {
    expect(endingLead(foldEnding(usage, []))).toBe("3 projects end by 7 Jan. Together they carry $330 a month of this unit's usage, from 2 people.")
  })
})

describe('the path months and sentence', () => {
  const months = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']
  const rows = (m: string, t: number, d: number, e: number, n: number) => [
    { month: m, group: 'tagged' as const, usd: t },
    { month: m, group: 'default' as const, usd: d },
    { month: m, group: 'earlier' as const, usd: e },
    { month: m, group: 'none' as const, usd: n },
  ]
  const built = buildPathMonths([...rows('2026-09', 41, 20, 20, 19), ...rows('2026-12', 62, 20, 9, 9)], months, '2026-12')

  it('adds each month to 100 and marks only the current month partial', () => {
    expect(built.find((m) => m.month === '2026-12')?.pct).toEqual({ tagged: 62, default: 20, earlier: 9, none: 9 })
    expect(built.filter((m) => m.partial).map((m) => m.month)).toEqual(['2026-12'])
    expect(built[0]!.pct).toBeNull()
  })
  it('names the change against the oldest earlier month whose way is recorded, in the bars own figures', () => {
    expect(pathSentence(built)).toBe("62% of December's usage so far was tagged by a person, a repo or a session, up from 41% in September. 9% still has no project.")
  })
  it('falls back to the oldest earlier month with data, says same, down, and nothing left without a project', () => {
    const b = buildPathMonths([...rows('2026-10', 50, 25, 25, 0), ...rows('2026-12', 50, 25, 25, 0)], months, '2026-12')
    expect(pathSentence(b)).toContain('the same as in October')
    expect(pathSentence(b)).toContain('Nothing is left without a project.')
    const c = buildPathMonths([...rows('2026-10', 70, 10, 10, 10), ...rows('2026-12', 50, 20, 20, 10)], months, '2026-12')
    expect(pathSentence(c)).toContain('down from 70% in October')
  })
  it('never compares against a month whose usage is mostly way not recorded', () => {
    const skip = buildPathMonths([...rows('2026-08', 0, 0, 100, 0), ...rows('2026-09', 30, 30, 30, 10), ...rows('2026-12', 60, 20, 10, 10)], months, '2026-12')
    expect(pathSentence(skip)).toContain('up from 30% in September')
    const none = buildPathMonths([...rows('2026-09', 0, 0, 100, 0), ...rows('2026-12', 60, 20, 10, 10)], months, '2026-12')
    expect(pathSentence(none)).toBe("60% of December's usage so far was tagged by a person, a repo or a session. 10% still has no project.")
  })
  it('judges "under half way not recorded" on the amounts, not the rounded bar', () => {
    const under = buildPathMonths([...rows('2026-10', 50.4, 0, 49.6, 0), ...rows('2026-12', 60, 20, 10, 10)], months, '2026-12')
    expect(under.find((m) => m.month === '2026-10')!.pct!.earlier,'the bar rounds to 50%, the case the rounded test got wrong').toBe(50)
    expect(pathSentence(under)).toContain('up from 50% in October')
    const over = buildPathMonths([...rows('2026-10', 49.6, 0, 50.4, 0), ...rows('2026-12', 60, 20, 10, 10)], months, '2026-12')
    const half = buildPathMonths([...rows('2026-10', 0.1, 0.2, 0.3, 0), ...rows('2026-12', 60, 20, 10, 10)], months, '2026-12')
    expect(half.find((m) => m.month === '2026-10')!.mostlyRecorded, 'exactly half is not under half, whatever the float sum says').toBe(false)
    expect(pathSentence(over)).toBe("60% of December's usage so far was tagged by a person, a repo or a session. 10% still has no project.")
  })
  it('says there is nothing to compare when no month has usage, and drops the comparison when only one does', () => {
    expect(pathSentence(buildPathMonths([], months, '2026-12'))).toContain('nothing to compare')
    const one = buildPathMonths(rows('2026-12', 1, 1, 1, 1), months, '2026-12')
    expect(pathSentence(one)).toBe("25% of December's usage so far was tagged by a person, a repo or a session. 25% still has no project.")
  })
  it('says under 1% when a little usage has no project, and nothing only when none has', () => {
    const b = buildPathMonths(rows('2026-12', 60, 29.9, 10, 0.1), months, '2026-12')
    expect(b.at(-1)!.pct!.none).toBe(0)
    expect(pathSentence(b)).toContain('Under 1% still has no project.')
    const sub = buildPathMonths(rows('2026-12', 100, 0, 0, 0.004), months, '2026-12')
    expect(sub.at(-1)!.usd.none).toBe(0)
    expect(pathSentence(sub)).toContain('Under 1% still has no project.')
  })
  it('rounds to whole percents that add to 100', () => {
    const p = monthPercents({ tagged: 1, default: 1, earlier: 1, none: 0 })!
    expect(p.tagged + p.default + p.earlier + p.none).toBe(100)
  })
  it('a month with no settled days is a column without figures', () => {
    const m: PathMonth = buildPathMonths([], ['2026-12'], '2026-12')[0]!
    expect(m).toMatchObject({ partial: true, totalUsd: 0, pct: null })
  })
})
