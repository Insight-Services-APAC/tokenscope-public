// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { statsWindowLabel, analyzeLabel } from '../../../app/utils/db-stats-labels'

const NOW = '2026-08-29T12:00:00.000Z'

describe('statsWindowLabel', () => {
  it('says the age could not be read when the read failed', () => {
    expect(statsWindowLabel({ databaseSince: null, available: false }, NOW)).toBe(
      'The age of these counters could not be read.',
    )
  })

  it('says never reset when the database genuinely has not been', () => {
    expect(statsWindowLabel({ databaseSince: null, available: true }, NOW)).toBe(
      'These counters have never been reset.',
    )
  })

  it('returns a WHOLE, well-formed sentence in every state', () => {
    const states = [
      undefined,
      { databaseSince: null, available: false },
      { databaseSince: null, available: true },
      { databaseSince: '2026-08-29T11:30:00.000Z', available: true },
      { databaseSince: '2026-08-19T12:00:00.000Z', available: true },
      { databaseSince: 'not-a-date', available: true },
    ]
    for (const st of states) {
      const out = statsWindowLabel(st, NOW)
      const why = JSON.stringify(st)
      expect(out, why).toMatch(/^[A-Z]/)
      expect(out, why).toMatch(/\.$/)
      expect(out, why).not.toMatch(/undefined|NaN|Invalid/)
      expect(out, why).not.toMatch(/ {2}|to\s*$|,\s*$/)
    }
  })

  it('scales the age from minutes to days', () => {
    expect(statsWindowLabel({ databaseSince: '2026-08-29T11:30:00.000Z', available: true }, NOW)).toBe(
      'Counts below run back to the last database-wide reset, 30 min ago.',
    )
    expect(statsWindowLabel({ databaseSince: '2026-08-29T02:00:00.000Z', available: true }, NOW)).toBe(
      'Counts below run back to the last database-wide reset, 10 h ago.',
    )
    expect(statsWindowLabel({ databaseSince: '2026-08-19T12:00:00.000Z', available: true }, NOW)).toBe(
      'Counts below run back to the last database-wide reset, 10 days ago.',
    )
  })

  it('never renders a negative age', () => {
    const out = statsWindowLabel({ databaseSince: '2026-08-29T12:00:05.000Z', available: true }, NOW)
    expect(out).not.toMatch(/-\d/)
    expect(out).toContain('ago')
  })

  it('calls it the DATABASE-WIDE reset, because a single table can be newer', () => {
    expect(statsWindowLabel({ databaseSince: '2026-08-27T12:00:00.000Z', available: true }, NOW)).toContain(
      'database-wide',
    )
  })
})

describe('analyzeLabel', () => {
  it('renders nothing when the server did not report the fields', () => {
    expect(analyzeLabel({}, NOW)).toBe('')
  })

  it('names members that were never analysed at all', () => {
    expect(analyzeLabel({ neverAnalyzed: 3, lastAnalyzed: null }, NOW)).toBe('NEVER analysed (3)')
  })

  it('reports drift only when there is drift', () => {
    expect(analyzeLabel({ lastAnalyzed: '2026-08-29T02:00:00.000Z', rowsChangedSinceAnalyze: 0 }, NOW)).toBe(
      'analysed 10h ago',
    )
    expect(analyzeLabel({ lastAnalyzed: '2026-08-29T02:00:00.000Z', rowsChangedSinceAnalyze: 4210 }, NOW)).toBe(
      'analysed 10h ago · 4,210 rows since',
    )
  })

  it('never renders a negative age', () => {
    const out = analyzeLabel({ lastAnalyzed: '2026-08-29T12:00:05.000Z', rowsChangedSinceAnalyze: 0 }, NOW)
    expect(out).toBe('analysed 0h ago')
  })

  it('degrades to ? on an unparseable instant rather than NaN', () => {
    expect(analyzeLabel({ lastAnalyzed: 'nonsense' }, NOW)).toBe('analysed ? ago')
  })
})
