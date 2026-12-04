import { describe, it, expect } from 'vitest'
import { clipToDetailFloor, providerDetailNote, PROVIDER_DETAIL_NOTE } from '../../../shared/reports/provider-detail-floor'

describe('clipToDetailFloor', () => {
  it('leaves a window alone while nothing is archived', () => {
    expect(clipToDetailFloor('2025-01-01', '2025-02-01', null)).toEqual({
      startDate: '2025-01-01',
      endDate: '2025-02-01',
      detailFrom: null,
      detailNote: null,
      retired: false,
    })
  })

  it('leaves a window that starts on or after the floor alone, with no note', () => {
    expect(clipToDetailFloor('2025-07-01', '2025-08-01', '2025-07-01').detailNote).toBeNull()
    expect(clipToDetailFloor('2025-09-01', '2025-10-01', '2025-07-01').startDate).toBe('2025-09-01')
  })

  it('clips a window that crosses the floor and says why', () => {
    expect(clipToDetailFloor('2025-05-01', '2025-09-01', '2025-07-01')).toEqual({
      startDate: '2025-07-01',
      endDate: '2025-09-01',
      detailFrom: '2025-07-01',
      detailNote: PROVIDER_DETAIL_NOTE,
      retired: false,
    })
  })

  it('makes a window wholly below the floor empty, never partial', () => {
    const w = clipToDetailFloor('2025-01-01', '2025-03-01', '2025-07-01')
    expect(w.startDate).toBe(w.endDate)
    expect(w.detailNote).toBe(PROVIDER_DETAIL_NOTE)
    expect(w.retired).toBe(true)
  })

  it('a window ending exactly on the floor is retired; one reaching a day past it is not', () => {
    expect(clipToDetailFloor('2025-05-01', '2025-07-01', '2025-07-01').retired).toBe(true)
    expect(clipToDetailFloor('2025-05-01', '2025-07-02', '2025-07-01').retired).toBe(false)
  })

  it('names the retention dial in the note, not a fixed 13', () => {
    const w = clipToDetailFloor('2025-05-01', '2025-09-01', '2025-07-01', 18)
    expect(w.detailNote).toBe(providerDetailNote(18))
    expect(w.detailNote).toContain('18 months')
  })

  it('states the 13 months and where the totals are, without an em dash', () => {
    expect(PROVIDER_DETAIL_NOTE).toBe('Model and person detail is kept for 13 months. Totals by Business Unit go further back.')
    expect(PROVIDER_DETAIL_NOTE).not.toContain('—')
  })
})
