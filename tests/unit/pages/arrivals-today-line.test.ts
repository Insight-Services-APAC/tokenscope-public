import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { arrivalsTodayLine, type ArrivalsToday } from '../../../shared/diagnostics/arrivals-today'

const base: ArrivalsToday = {
  day: '2026-11-18',
  from: '2026-11-18T00:00:00.000Z',
  to: '2026-11-18T10:30:20.000Z',
  received: 12345,
  dropped: 0,
  stored: 12300,
  difference: 45,
  status: 'measured',
  reason: null,
}

describe('arrivalsTodayLine', () => {
  it('says the three figures in plain words when measured', () => {
    expect(arrivalsTodayLine(base)).toBe(
      'Today (UTC, 2026-11-18): 12,345 rows received at the source, 12,300 stored, difference 45.',
    )
  })

  it('names dropped rows only when the source recorded some', () => {
    expect(arrivalsTodayLine({ ...base, dropped: 7 })).toBe(
      'Today (UTC, 2026-11-18): 12,345 rows received at the source, 12,300 stored, difference 45. The source recorded 7 rows dropped.',
    )
  })

  it('a count that was not measured reads "could not be measured (reason)", never 0', () => {
    const line = arrivalsTodayLine({
      ...base,
      received: null,
      dropped: null,
      difference: null,
      status: 'partial',
      reason: 'the source: no data collection rule is configured',
    })
    expect(line).toBe(
      'Today (UTC, 2026-11-18): rows received at the source could not be measured, 12,300 stored, difference could not be measured (the source: no data collection rule is configured).',
    )
    expect(line).not.toMatch(/\b0\b/)
  })

  it('a measured zero is shown as 0', () => {
    expect(arrivalsTodayLine({ ...base, received: 0, stored: 0, difference: 0 })).toBe(
      'Today (UTC, 2026-11-18): 0 rows received at the source, 0 stored, difference 0.',
    )
  })

  it('has no em dash in any state', () => {
    const states: ArrivalsToday[] = [
      base,
      { ...base, received: null, stored: null, difference: null, status: 'unknown', reason: 'the source: x; storage: y' },
    ]
    for (const s of states) expect(arrivalsTodayLine(s)).not.toContain('—')
  })
})

describe('the panel', () => {
  const ROOT = resolve(__dirname, '../../..')
  const COMPONENT = readFileSync(resolve(ROOT, 'app/components/admin/ArrivalsTodayLine.vue'), 'utf8')
  const PAGE = readFileSync(resolve(ROOT, 'app/pages/admin/diagnostics.vue'), 'utf8')

  it('is on the Diagnostics page, gated like the probes', () => {
    expect(PAGE).toContain('<AdminArrivalsTodayLine :enabled="isAdmin" />')
  })

  it('reads lazily on the client, with its own skeleton while absent', () => {
    expect(COMPONENT).toMatch(/useLazyFetch<ArrivalsToday \| null>\('\/api\/v1\/admin\/diagnostics\/arrivals-today'/)
    expect(COMPONENT).toContain('server: false')
    expect(COMPONENT).toContain('data-testid="admin-diag-arrivals-today-skeleton"')
    expect(COMPONENT).toContain('{{ line }}')
  })

  it('never reads the browser clock and has no em dash', () => {
    expect(COMPONENT).not.toMatch(/new Date\(|Date\.now\(/)
    expect(COMPONENT).not.toContain('—')
  })
})
