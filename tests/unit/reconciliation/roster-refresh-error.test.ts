import { describe, it, expect } from 'vitest'
import {
  RosterReadRefused,
  rosterReadProgress,
  rosterRefreshError,
  safeRosterError,
  shownAttemptReason,
} from '../../../server/reconciliation/directory-roster'
import { GraphHttpError } from '../../../server/azure/directory'

describe('safeRosterError', () => {
  it('keeps Graph\'s own fixed message: the status, the path and the code', () => {
    const err = new GraphHttpError(403, '/users', 'Graph request failed (403) for /users: Authorization_RequestDenied.')
    expect(safeRosterError(err)).toBe('Graph request failed (403) for /users: Authorization_RequestDenied.')
  })

  it('keeps the roster\'s own refusal', () => {
    expect(safeRosterError(new RosterReadRefused('The directory read returned no users.'))).toBe(
      'The directory read returned no users.',
    )
  })

  it('drops any other error\'s text: a database error can carry the rows it was writing', () => {
    const err = Object.assign(new Error('Failed query: INSERT ... params: ann@example.com, Ann Smith'), { code: '23505' })
    const safe = safeRosterError(err)
    expect(safe).not.toContain('ann@example.com')
    expect(safe).not.toContain('Failed query')
    expect(safe).toBe('Error [23505] (the server log has the details)')
  })

  it('keeps a network error\'s system code, not its host', () => {
    const err = Object.assign(new TypeError('fetch failed: connect ECONNREFUSED 10.1.2.3:443'), { code: 'ECONNREFUSED' })
    expect(safeRosterError(err)).toBe('TypeError [ECONNREFUSED] (the server log has the details)')
  })

  it('finds a system code wrapped in the cause, as fetch and drizzle wrap it', () => {
    const socket = Object.assign(new Error('read ECONNRESET 10.1.2.3:443'), { code: 'ECONNRESET' })
    const err = new TypeError('fetch failed', { cause: socket })
    expect(safeRosterError(err)).toBe('TypeError [ECONNRESET] (the server log has the details)')
  })

  it('ignores a code that is not a plain identifier', () => {
    const err = Object.assign(new Error('x'), { code: 'see https://evil.example' })
    expect(safeRosterError(err)).toBe('Error (the server log has the details)')
  })
})

describe('rosterRefreshError', () => {
  it('names the reason for a failed read and for a wait after one, and nothing otherwise', () => {
    expect(rosterRefreshError({ status: 'failed', error: 'Graph request failed (403) for /users.' })).toBe(
      'Graph request failed (403) for /users.',
    )
    expect(rosterRefreshError({ status: 'backing-off', error: 'Graph request failed (400) for /users.', attemptedAt: '2026-11-18T08:00:00.000Z' })).toBe(
      'Graph request failed (400) for /users.',
    )
    expect(rosterRefreshError({ status: 'backing-off', error: null, attemptedAt: null })).toBeNull()
    expect(rosterRefreshError({ status: 'fresh' })).toBeNull()
    expect(rosterRefreshError({ status: 'read', users: 3, pages: 1, elapsedMs: 900 })).toBeNull()
    expect(rosterRefreshError(null)).toBeNull()
  })

  it('caps a long reason at 300 characters', () => {
    const long = rosterRefreshError({ status: 'failed', error: 'x'.repeat(1000) })!
    expect(long).toHaveLength(300)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('shownAttemptReason', () => {
  it('shows a reason safeRosterError wrote', () => {
    for (const r of [
      'Graph request failed (403) for /users: Authorization_RequestDenied.',
      'Graph request failed (429) for /users.',
      'The directory read returned no users.',
      'The directory read returned 12 users; the roster holds 700. Not replaced.',
      'TypeError [ECONNRESET] (the server log has the details)',
    ]) {
      expect(shownAttemptReason(r)).toBe(r)
    }
  })

  it('shows a reason with how far the read got, and the limit that stopped it (issue 705)', () => {
    for (const r of [
      'Graph request failed (429) for /users. Read so far: 12 pages, 11988 users, 96 s.',
      'The directory read stopped: a page took over 30 s (page-timeout). The next attempt asks for 499 people a page. Read so far: 3 pages, 2997 users, 95 s.',
      'The directory read stopped: no page arrived within the 120 s a run may spend reading (read-budget). Read so far: 0 pages, 0 users, 120 s.',
      'TypeError [ECONNRESET] (the server log has the details) Read so far: 1 pages, 999 users, 4 s.',
    ]) {
      expect(shownAttemptReason(r)).toBe(r)
    }
    expect(shownAttemptReason('The directory read stopped: Ann Smith at 10.1.2.3')).toBe(
      'An earlier attempt failed (the server log has the details).',
    )
    expect(shownAttemptReason('Failed query: ann@example.com Read so far: 1 pages, 2 users, 3 s.')).toBe(
      'An earlier attempt failed (the server log has the details).',
    )
  })

  it('never shows a reason stored before it: free text could hold a row or a host', () => {
    for (const legacy of [
      'Failed query: INSERT INTO directory_roster ... params: ann@example.com <- caused by: duplicate key',
      'TypeError: fetch failed <- caused by: [ECONNREFUSED] connect ECONNREFUSED 10.1.2.3:443',
    ]) {
      expect(shownAttemptReason(legacy)).toBe('An earlier attempt failed (the server log has the details).')
    }
    expect(shownAttemptReason(null)).toBeNull()
  })
})

describe('rosterReadProgress', () => {
  it('says how far the read got: in progress, to the end, or another run reading (issue 705)', () => {
    expect(rosterReadProgress({ status: 'paging', pages: 4, users: 3996, elapsedMs: 118_400 })).toBe(
      'Read in progress: 4 pages, 3996 users, 118 s so far. The next run continues it.',
    )
    expect(rosterReadProgress({ status: 'read', pages: 15, users: 14012, elapsedMs: 410_000 })).toBe(
      'Read to the end: 15 pages, 14012 users, 410 s.',
    )
    expect(rosterReadProgress({ status: 'busy' })).toBe('Another run is reading the directory.')
    expect(rosterReadProgress({ status: 'failed', error: 'x' })).toBeNull()
    expect(rosterReadProgress({ status: 'fresh' })).toBeNull()
    expect(rosterReadProgress(null)).toBeNull()
  })
})
