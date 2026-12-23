import { describe, it, expect } from 'vitest'
import { compareWindows, largestMover, pairMembers, moverSentence } from '../../../server/projects/team-change'
import { closeOutCsv } from '../../../server/projects/close-out'
import { CLOSE_OUT_CSV_HEADER, type ProjectCloseOutResponse } from '../../../shared/schemas/project-close-out'
import { monthRangeUtc } from '../../../server/utils/period'

const person = (id: string, costUsd: number, unpriced = false) => ({ teammateId: id, displayName: `Person ${id}`, email: `${id}@x.test`, costUsd, tokens: 0, activeDays: 1, lastEvent: null, ...(unpriced ? { unpriced } : {}) })

describe('compareWindows', () => {
  const aug = monthRangeUtc('2026-08')
  const month = { startIso: aug.startIso, endIso: aug.endIso, isMonth: true, monthRange: aug }

  it('compares the settled days of a running month with the same days of the month before, never today', () => {
    const w = compareWindows(month, '2026-08-10')!
    expect(w.days).toBe(10)
    expect(w.current).toEqual({ startIso: '2026-08-01T00:00:00.000Z', endIso: '2026-08-11T00:00:00.000Z' })
    expect(w.previous).toEqual({ startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-07-11T00:00:00.000Z' })
    expect(w.label).toBe('vs last month')
  })

  it('caps both sides at the shorter month once the month is over', () => {
    const sep = monthRangeUtc('2026-09')
    const w = compareWindows({ startIso: sep.startIso, endIso: sep.endIso, isMonth: true, monthRange: sep }, '2026-12-01')!
    expect(w.days).toBe(30)
    const oct = monthRangeUtc('2026-10')
    const o = compareWindows({ startIso: oct.startIso, endIso: oct.endIso, isMonth: true, monthRange: oct }, '2026-12-01')!
    expect(o.days).toBe(30)
    expect(o.previous.endIso).toBe('2026-10-01T00:00:00.000Z')
  })

  it('has nothing to compare before one day has settled', () => {
    expect(compareWindows(month, '2026-07-31')).toBeNull()
  })

  it('has no comparison for a custom range, since the column is vs last month', () => {
    expect(compareWindows({ startIso: '2026-08-10T00:00:00.000Z', endIso: '2026-08-15T00:00:00.000Z', isMonth: false, monthRange: null }, '2026-08-20')).toBeNull()
  })
})

describe('largestMover', () => {
  it('names one person who is more than half of a rise of 10% or more', () => {
    const figs = pairMembers([person('a', 300), person('b', 110)], [person('a', 100), person('b', 100)])
    const m = largestMover(figs)!
    expect(m.figure.teammateId).toBe('a')
    expect(m.sharePct).toBe(95)
    expect(m.totalPct).toBe(105)
    expect(moverSentence(m, 'against last month')).toBe('Person a accounts for 95% of the 105% rise against last month, up $200 from $100 to $300.')
  })

  it('names nobody when the rise is under 10%, when no one is over half of it, or when spend fell', () => {
    expect(largestMover(pairMembers([person('a', 105), person('b', 100)], [person('a', 100), person('b', 100)]))).toBeNull()
    expect(largestMover(pairMembers([person('a', 200), person('b', 200)], [person('a', 100), person('b', 100)]))).toBeNull()
    expect(largestMover(pairMembers([person('a', 50)], [person('a', 100)]))).toBeNull()
    expect(largestMover(pairMembers([person('a', 50)], []))).toBeNull()
  })

  it("names nobody while anyone's usage has no price, on either side, that person or another", () => {
    const now = [person('a', 300), person('b', 110)]
    const before = [person('a', 100), person('b', 100)]
    expect(largestMover(pairMembers(now, before))).not.toBeNull()
    expect(largestMover(pairMembers(now, [person('a', 100, true), person('b', 100)]))).toBeNull()
    expect(largestMover(pairMembers([person('a', 300, true), person('b', 110)], before))).toBeNull()
    expect(largestMover(pairMembers([person('a', 300), person('b', 110, true)], before))).toBeNull()
    expect(largestMover(pairMembers([...now, person('new', 0, true)], before))).toBeNull()
    expect(largestMover(pairMembers(now, [...before, person('gone', 0, true)]))).toBeNull()
  })

  it('counts a person who only spent in the earlier window towards the totals', () => {
    const figs = pairMembers([person('a', 100)], [person('a', 100), person('gone', 100)])
    expect(figs.find((f) => f.teammateId === 'gone')).toMatchObject({ cur: 0, prev: 100 })
    expect(largestMover(figs)).toBeNull()
  })
})

describe('closeOutCsv', () => {
  const base: ProjectCloseOutResponse = {
    project: { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATLAS', display_name: 'Atlas, migration', type: 'billable', wbs_code: 'W-1', end_date: '2026-07-31' },
    window: { from: '2026-06-15', to: '2026-07-31', days: 47 },
    spend: { total_usd: '300.00', people_usd: '300.00', agent_run_usd: '0.00', tokens: 900, budget_usd: '400.00', used_pct: 75, sentence: 'x' },
    people: { contributors: 1, assigned_people: 0, sessions: 4 },
    untagged: { conversations: 2, cost_usd: '12.50', tokens: 10 },
    by_kind: [{ activity: null, label: 'Kind of work not given', cost_usd: '300.00', tokens: 900 }],
    by_model: [{ key: 'm', label: 'Model M', cost_usd: '300.00', tokens: 900, gap_reason: null }],
    members: [{ display_name: 'Ana', email: 'ana@x.test', cost_usd: '300.00', tokens: 900, active_days: 5, share_pct: 100 }],
    assigned_usd: '0.00',
    viewer: { names_visible: true },
  }

  it('starts with the fixed header and carries every table row', () => {
    const lines = closeOutCsv(base).trimEnd().split('\n')
    expect(lines[0]).toBe(CLOSE_OUT_CSV_HEADER)
    expect(lines).toContain('summary,Total spend,,300.00,900,,,')
    expect(lines).toContain('project,"Atlas, migration",,,,,,')
    expect(lines).toContain('kind,Kind of work not given,,300.00,900,,,')
    expect(lines).toContain('model,Model M,,300.00,900,,,Model M')
    expect(lines).toContain('member,Ana,ana@x.test,300.00,900,100,5,')
    expect(lines).toContain('untagged,Members session usage in these dates on no project (not provider-reported days or Microsoft 365),,12.50,10,,2,')
  })

  it('says when the total is a lower bound, and not otherwise', () => {
    const csv = closeOutCsv({ ...base, spend: { ...base.spend, lower_bound: true } })
    expect(csv).toContain('Total spend is a lower bound: some usage has no price yet')
    expect(closeOutCsv(base)).not.toContain('lower bound')
  })

  it('shows the display name for a model and keeps the raw id in its own column', () => {
    const csv = closeOutCsv({ ...base, by_model: [{ key: 'k', label: 'claude-opus-5-5', cost_usd: '300.00', tokens: 900, gap_reason: null }] })
    expect(csv.split('\n')).toContain('model,Opus 5.5,,300.00,900,,,claude-opus-5-5')
    expect(CLOSE_OUT_CSV_HEADER.split(',').at(-1)).toBe('model_id')
  })

  it('leaves the model id empty on a remainder row that names no model', () => {
    const csv = closeOutCsv({ ...base, by_model: [{ key: 'gap', label: 'Not split by model', cost_usd: '20.00', tokens: 0, gap_reason: 'provider-reported' }] })
    expect(csv.split('\n')).toContain('model,Not split by model,,20.00,0,,,')
  })

  it('leaves the model id empty on a remainder row with no reason given', () => {
    for (const key of ['__null_model', '__provider_usage_model', '__billed_no_model']) {
      const csv = closeOutCsv({ ...base, by_model: [{ key, label: 'Not split by model', cost_usd: '20.00', tokens: 0, gap_reason: null }] })
      expect(csv.split('\n')).toContain('model,Not split by model,,20.00,0,,,')
    }
  })

  it('has no member rows when the viewer may not see names', () => {
    const csv = closeOutCsv({ ...base, members: [], viewer: { names_visible: false } })
    expect(csv).not.toContain('ana@x.test')
    expect(csv).not.toContain('\nmember,')
  })
})
