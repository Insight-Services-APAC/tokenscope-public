import { describe, it, expect } from 'vitest'
import { regionOpeningSentence, BU_NOUN, PRACTICE_NOUN, type RegionOpeningInput } from '../../../shared/reports/region-opening'

const base: RegionOpeningInput = {
  name: 'APAC',
  lens: 'usage',
  totalUsd: 11240,
  changePct: 0.04,
  activeUsers: 212,
  monthLabel: 'December 2026',
  range: null,
  monthToDate: true,
  groups: [
    { label: 'A', value: 5000 },
    { label: 'B', value: 3000 },
    { label: 'C', value: 1500 },
    { label: 'D', value: 1000 },
    { label: 'E', value: 740 },
  ],
  groupNoun: BU_NOUN,
}

describe('regionOpeningSentence', () => {
  it('states usage, change, concentration and people', () => {
    expect(regionOpeningSentence(base)).toBe(
      'APAC has used $11,240 so far in December 2026, 4% more than at the same day last month. Two Business Units make up 71% of it, and 212 people were active.',
    )
  })

  it('names no share while a group in it can still change, even when the total is known', () => {
    const groups = [{ label: 'North', value: 70 }, { label: 'South', value: 20 }, { label: 'Not in a unit', value: 10, isDefault: true }]
    const known: RegionOpeningInput = { ...base, lens: 'chargeback', totalUsd: 100, groups }
    expect(regionOpeningSentence(known)).toContain('One Business Unit makes up 70% of it')
    for (const at of [0, 1, 2]) {
      expect(regionOpeningSentence({ ...known, groups: groups.map((g, n) => (n === at ? { ...g, incomplete: true } : g)) })).not.toContain('makes up')
      expect(regionOpeningSentence({ ...known, groups: groups.map((g, n) => (n === at ? { ...g, value: null } : g)) })).not.toContain('makes up')
    }
  })

  it('says nothing about change for a range', () => {
    const s = regionOpeningSentence({ ...base, range: { from: '2026-11-03', to: '2026-11-20' }, changePct: null, monthToDate: false })
    expect(s).toContain('from 2026-11-03 to 2026-11-20')
    expect(s).not.toMatch(/more|less|same/)
  })

  it('compares with the month before for a finished month, and says about the same near zero', () => {
    const s = regionOpeningSentence({ ...base, monthToDate: false, changePct: -0.2 })
    expect(s).toContain('in December 2026, 20% less than the month before.')
    expect(regionOpeningSentence({ ...base, changePct: 0.001 })).toContain('about the same as at the same day last month')
    expect(regionOpeningSentence({ ...base, monthToDate: false, previousCut: true, changePct: 0.1 })).toContain('10% more than the same days of the month before.')
  })

  it('names the chargeback lens and leaves the unallocated row out of the leaders', () => {
    const s = regionOpeningSentence({
      ...base,
      lens: 'chargeback',
      totalUsd: 100,
      groups: [{ label: 'Unallocated', value: 80, isDefault: true }, { label: 'A', value: 12 }, { label: 'B', value: 8 }],
    })
    expect(s).toContain('has $100 chargeable')
    expect(s).not.toContain('make up')
  })

  it('skips concentration when a few groups do not reach half, or only one group exists', () => {
    const flat = Array.from({ length: 10 }, (_, i) => ({ label: `g${i}`, value: 10 }))
    expect(regionOpeningSentence({ ...base, groups: flat })).not.toContain('make up')
    expect(regionOpeningSentence({ ...base, groups: [{ label: 'A', value: 5 }] })).not.toContain('make up')
  })

  it('uses singular forms', () => {
    const s = regionOpeningSentence({ ...base, activeUsers: 1, groupNoun: PRACTICE_NOUN, groups: [{ label: 'A', value: 90 }, { label: 'B', value: 10 }] })
    expect(s).toContain('One practice makes up 90% of it, and 1 person was active.')
  })

  it('leaves out people when none were active', () => {
    expect(regionOpeningSentence({ ...base, activeUsers: 0, groups: [] })).toBe(
      'APAC has used $11,240 so far in December 2026, 4% more than at the same day last month.',
    )
  })
})
