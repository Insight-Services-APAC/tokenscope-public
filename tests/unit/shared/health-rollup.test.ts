import { describe, it, expect } from 'vitest'
import { workRollup, workerCountersInWords } from '../../../shared/diagnostics/health-rollup'

const none = { rowsAffected: null, sessionsProcessed: null, newEventsSeen: null, sourceCoverage: null, sourceRowsReceived: null, sourceRowsDropped: null }

describe('workRollup', () => {
  it('says N of M succeeding', () => {
    const r = workRollup(Array.from({ length: 20 }, () => ({ rag: 'ok' as const })))
    expect(r.title).toBe('Scheduled work, 20 of 20 succeeding')
    expect(r.status).toBe('ok')
  })
  it('a failing or stale worker makes the area a problem, a switched-off one does not', () => {
    expect(workRollup([{ rag: 'ok' }, { rag: 'failing' }]).status).toBe('problem')
    expect(workRollup([{ rag: 'ok' }, { rag: 'stale' }]).status).toBe('problem')
    const off = workRollup([{ rag: 'ok' }, { rag: 'disabled' }])
    expect(off.status).toBe('ok')
    expect(off.title).toBe('Scheduled work, 1 of 2 succeeding')
    expect(off.off).toBe(1)
  })
  it('unreadable is a problem, empty is unknown', () => {
    expect(workRollup([], true).status).toBe('problem')
    expect(workRollup([]).status).toBe('unknown')
    expect(workRollup(null).title).toBe('Scheduled work, no runs yet')
  })
})

describe('workerCountersInWords', () => {
  it('is null when the worker reports nothing', () => {
    expect(workerCountersInWords(none)).toBeNull()
  })
  it('never prints a question mark for a missing value', () => {
    const s = workerCountersInWords({ ...none, rowsAffected: 12 })!
    expect(s).toBe('Wrote 12.')
    expect(s).not.toContain('?')
  })
  it('reads in plain words', () => {
    expect(workerCountersInWords({ ...none, newEventsSeen: 40, rowsAffected: 38 })).toBe('Read 40 new records, wrote 38.')
    expect(workerCountersInWords({ ...none, newEventsSeen: 1, rowsAffected: 0, sourceRowsReceived: 9, sourceRowsDropped: 2 })).toBe(
      'Read 1 new record, wrote 0, source sent 9, 2 dropped.',
    )
  })
})
