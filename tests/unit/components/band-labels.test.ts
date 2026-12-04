import { describe, it, expect } from 'vitest'
import {
  periodBandWindow,
  periodBandBasis,
  rollingBandNote,
} from '../../../app/components/reporting/band-labels'

const JULY = { month: '2026-07' }
const RANGE = { month: '2026-06', range: { from: '2026-06-14', to: '2026-08-02' } }

describe('periodBandWindow', () => {
  it('names a whole-month window for the month', () => {
    expect(periodBandWindow(JULY)).toBe('July 2026')
  })

  it('PRINTS a custom range rather than naming it after its start month', () => {
    expect(periodBandWindow(RANGE)).toBe('2026-06-14 → 2026-08-02')
    expect(periodBandWindow(RANGE)).not.toContain('June')
  })
})

describe('periodBandBasis', () => {
  it('says "month to date" only while the server says the month is running', () => {
    const running = periodBandBasis(JULY, { scopeLabel: 'APAC', lane: 'usage', inProgress: true })
    const closed = periodBandBasis(JULY, { scopeLabel: 'APAC', lane: 'usage', inProgress: false })
    expect(running).toBe('attributed usage · APAC · month to date')
    expect(closed).toBe('attributed usage · APAC · full month')
  })

  it('names the RANGE span rather than a month word, in range mode', () => {
    expect(periodBandBasis(RANGE, { scopeLabel: 'APAC', lane: 'usage', inProgress: false })).toBe(
      'attributed usage · APAC · the selected range',
    )
  })

  it('names the lane, so the band cannot inherit the wrong one', () => {
    const billed = periodBandBasis(JULY, { scopeLabel: 'APAC', lane: 'chargeback', inProgress: true })
    expect(billed).toContain('chargeback · billed')
    expect(billed).not.toContain('attributed usage')
  })

  it('OMITS the scope rather than inventing one when the server named none', () => {
    const basis = periodBandBasis(JULY, { scopeLabel: null, lane: 'usage', inProgress: true })
    expect(basis).toBe('attributed usage · month to date')
    expect(basis).not.toContain('· ·')
  })
})

describe('rollingBandNote', () => {
  it('names the month the rolling figures do NOT sum into', () => {
    expect(rollingBandNote(JULY, false)).toBe('does not sum into July')
  })

  it('does NOT claim two identical windows are incomparable', () => {
    expect(rollingBandNote(RANGE, true)).toBe('same window as the band above')
  })

  it('trusts the RENDERED comparison over the month/range shape', () => {
    expect(rollingBandNote(JULY, true)).toBe('same window as the band above')
  })

  it('says nothing at all rather than quoting an unparseable month back', () => {
    expect(rollingBandNote({ month: '2026-13' }, false)).toBeNull()
  })
})
