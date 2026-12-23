import { describe, expect, it } from 'vitest'
import { compactCredits, gapSentence, markerFlags, sharePct, shownSeatRows, unitPrice, zeroScale } from '../../../app/utils/m365-page'
import { creditDays, dayAfter, pageBody } from '../m365/microsoft-page-fixture'

describe('Microsoft page wording', () => {
  it('shortens large credit counts and never rounds a real use down to zero', () => {
    expect([1_200_000, 480_000, 999.6, 12, 0].map(compactCredits)).toEqual(['1.2M', '480K', '1000', '12', '0'])
    expect(compactCredits(0.4)).toBe('<1')
  })

  it('shows a price with every decimal it has', () => {
    expect([30, 0.01, 0.008, 19.5].map(unitPrice)).toEqual(['$30', '$0.01', '$0.008', '$19.50'])
  })

  it('keeps a share short of all or nothing until it really is', () => {
    expect(sharePct(118, 170)).toBe('69%')
    expect(sharePct(999, 1000)).toBe('99%')
    expect(sharePct(1, 1000)).toBe('<1%')
    expect(sharePct(0, 10)).toBe('0%')
    expect(sharePct(10, 10)).toBe('100%')
    expect(sharePct(0, 0)).toBeNull()
  })
})

describe('zeroScale', () => {
  it('starts at zero, ends above the largest value and has whole steps', () => {
    expect(zeroScale([418, 182], 2)).toEqual({ max: 500, ticks: [0, 250, 500] })
    for (const top of [1, 3, 5, 17, 418, 117_000]) {
      const s = zeroScale([top, null], 2)
      expect(s.ticks[0]).toBe(0)
      expect(s.max).toBeGreaterThanOrEqual(top)
      expect(s.ticks.every(Number.isInteger)).toBe(true)
    }
  })

  it('still draws an axis when every value is zero or missing', () => {
    expect(zeroScale([0, null]).ticks).toEqual([0, 1])
    expect(zeroScale([]).ticks).toEqual([0, 1])
  })
})

describe('shownSeatRows', () => {
  const rows = pageBody().seats!.rows

  it('opens a unit at any depth, and shows nothing under a closed parent', () => {
    expect(shownSeatRows(rows, new Set()).map((r) => r.row.key)).toEqual(['cloud', 'data', 'apac', 'none'])
    expect(shownSeatRows(rows, new Set(['analytics'])).map((r) => r.row.key)).toEqual(['cloud', 'data', 'apac', 'none'])
    const all = shownSeatRows(rows, new Set(['data', 'analytics']))
    expect(all.map((r) => [r.row.key, r.depth, r.under])).toEqual([
      ['cloud', 0, null],
      ['data', 0, null],
      ['analytics', 1, 'Data and AI'],
      ['reporting', 2, 'Analytics Engineering'],
      ['direct:analytics', 2, 'Analytics Engineering'],
      ['direct:data', 1, 'Data and AI'],
      ['apac', 0, null],
      ['none', 0, null],
    ])
  })

  it('offers to open only units that have units under them', () => {
    expect(shownSeatRows(rows, new Set(['data'])).filter((r) => r.opens).map((r) => r.row.key)).toEqual(['data', 'analytics'])
  })
})

describe('markerFlags', () => {
  const days = creditDays()

  it('puts notes of one day on one flag and gives close flags rows of their own', () => {
    const at = (i: number, title: string) => ({ day: dayAfter('2026-10-20', i), title })
    const flags = markerFlags(days, [at(10, 'A'), at(10, 'B'), at(11, 'C'), at(14, 'D'), at(30, 'E')])
    expect(flags.map((f) => [f.n, f.index, f.lane, f.titles])).toEqual([
      [1, 10, 0, ['A', 'B']],
      [2, 11, 1, ['C']],
      [3, 14, 0, ['D']],
      [4, 30, 0, ['E']],
    ])
  })

  it('needs four rows at most, however many notes there are', () => {
    const flags = markerFlags(days, days.map((d) => ({ day: d.day, title: 'x' })))
    expect(flags).toHaveLength(56)
    expect(Math.max(...flags.map((f) => f.lane))).toBe(3)
  })

  it('leaves out a note on a day that is not on the chart', () => {
    expect(markerFlags(days, [{ day: '2026-01-01', title: 'Old' }])).toEqual([])
  })
})

describe('gapSentence', () => {
  const without = (...gone: number[]) => creditDays(14).map((d, i) => (gone.includes(i) ? { ...d, credits: null } : d))

  it('says nothing when every day has a figure, a zero included', () => {
    expect(gapSentence(creditDays(14).map((d) => ({ ...d, credits: 0 })))).toBeNull()
  })

  it('names the gaps, joining days in a row', () => {
    expect(gapSentence(without(3))).toBe('Microsoft has given no figure for 1 of these 14 days (23 Oct). It is a gap, not a zero.')
    expect(gapSentence(without(0, 1, 2, 6))).toBe('Microsoft has given no figure for 4 of these 14 days (20 Oct to 22 Oct, 26 Oct). They are gaps, not zeros.')
  })

  it('stops naming after three gaps', () => {
    expect(gapSentence(without(0, 2, 4, 6))).toContain('(20 Oct, 22 Oct, 24 Oct and others)')
  })
})
