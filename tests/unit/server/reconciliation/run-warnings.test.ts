import { describe, it, expect } from 'vitest'
import { deriveRunWarnings } from '../../../../server/reconciliation/run-warnings'

describe('deriveRunWarnings', () => {
  it('returns [] for null / non-object (legacy rows, pre-0042)', () => {
    expect(deriveRunWarnings(null)).toEqual([])
    expect(deriveRunWarnings(undefined)).toEqual([])
    expect(deriveRunWarnings('nope')).toEqual([])
    expect(deriveRunWarnings(42)).toEqual([])
  })

  it('returns [] for a clean reconciliation-sync result', () => {
    expect(
      deriveRunWarnings({
        scopesConsidered: 2,
        scopesRun: 2,
        scopesSkippedNoAdapter: 0,
        scopesSkippedNoCredential: 0,
        scopesErrored: 0,
        rowsWritten: 5,
      }),
    ).toEqual([])
  })

  it('says how many parts failed, and which was first', () => {
    expect(deriveRunWarnings({ partsFailed: 2, firstPartFailure: 'Campaign a: boom' })).toEqual(['2 part(s) of the run failed; first: Campaign a: boom'])
    expect(deriveRunWarnings({ partsFailed: 1 })).toEqual(['1 part(s) of the run failed'])
  })

  it('surfaces reconciliation-sync scope problems', () => {
    const w = deriveRunWarnings({
      scopesErrored: 1,
      scopesSkippedNoCredential: 2,
      scopesSkippedNoAdapter: 1,
      rowsWritten: 0,
    })
    expect(w).toContain('1 scope(s) errored')
    expect(w).toContain('2 scope(s) missing credentials')
    expect(w).toContain('1 scope(s) without a registered adapter')
  })

  it('surfaces identity-sync + engine problems', () => {
    expect(deriveRunWarnings({ resolversRun: 1, resolversErrored: 1, upserts: 0 })).toContain(
      '1 identity resolver(s) errored',
    )
    expect(deriveRunWarnings({ skippedInvalid: 3, skippedUnresolved: 2 })).toEqual([
      '3 line(s) skipped as invalid',
      '2 line(s) skipped (teammate unresolved)',
    ])
  })

  it('ignores non-finite / unknown keys without throwing', () => {
    expect(deriveRunWarnings({ scopesErrored: NaN, other: 'x' })).toEqual([])
  })

  it('surfaces a silent GitHub App -> PAT credential downgrade', () => {
    const w = deriveRunWarnings({ scopesRun: 3, githubCredentialMirrorWarnings: 2 })
    expect(w).toContain('2 enterprise(s) silently using PAT mode despite an App key')
    expect(deriveRunWarnings({ githubCredentialMirrorWarnings: 0 })).toEqual([])
  })

  it('surfaces an incomplete seat roster and an unreadable license org', () => {
    expect(deriveRunWarnings({ copilotSeatRosterIncomplete: 1 })).toContain(
      '1 enterprise(s) returned an incomplete seat roster — seat counts understated and the seat prune was skipped',
    )
    expect(deriveRunWarnings({ copilotSeatOrgsUnavailable: 3 })).toContain(
      '3 Copilot license org(s) could not be read — roster UNKNOWN (App not installed / pull failed); the seat prune was skipped',
    )
    expect(deriveRunWarnings({ copilotSeatRosterIncomplete: 0, copilotSeatOrgsUnavailable: 0 })).toEqual([])
    expect(
      deriveRunWarnings({ copilotSeatRosterIncomplete: 2, copilotSeatOrgsUnavailable: 1 }),
    ).toHaveLength(2)
  })

  it('surfaces a truncated Copilot seat roster from the AGGREGATED counts', () => {
    expect(deriveRunWarnings({ copilotSeatPagesCapped: 1 })).toContain(
      '1 enterprise(s) hit the seat pagination cap — roster truncated, seat counts understated',
    )
    expect(deriveRunWarnings({ copilotSeatPageShort: 2 })).toContain(
      '2 enterprise(s) ended the seat pull on a short page — roster may be incomplete',
    )
    expect(deriveRunWarnings({ copilotSeatPagesCapped: 0, copilotSeatPageShort: 0 })).toEqual([])
    expect(deriveRunWarnings({ seatPagesCapped: true, seatPageShort: true })).toEqual([])
  })

  it('surfaces a failed pooled billing credential, read or save rather than a green, empty run', () => {
    expect(deriveRunWarnings({ enterprisesRun: 0, enterprisesErrored: 1 })).toContain(
      '1 credential, read or save failure(s): pooled chargeback may be stale or under-booked until re-run',
    )
    expect(deriveRunWarnings({ enterprisesErrored: 2, readFailureStatuses: '403' })).toContain(
      '2 credential, read or save failure(s): pooled chargeback may be stale or under-booked until re-run (failed reads include HTTP 403)',
    )
    expect(
      deriveRunWarnings({
        enterprisesErrored: 2,
        readFailureStatuses: '403',
        failureReasons: '2026-12 read HTTP 403; 2026-11 save code 22P02',
      }),
    ).toContain(
      '2 credential, read or save failure(s): pooled chargeback may be stale or under-booked until re-run (2026-12 read HTTP 403; 2026-11 save code 22P02)',
    )
    expect(deriveRunWarnings({ enterprisesSkippedNoCredential: 2 })).toContain(
      '2 enterprise(s) skipped with no wired credential — pooled bill not read',
    )
    expect(deriveRunWarnings({ unsettledOrgMonths: 3 })).toContain(
      '3 org-month(s) unsettled (usage present but no licence charge read) — licence cost missing from pooled chargeback',
    )
    expect(deriveRunWarnings({ unclassifiedOrgMonths: 4 })).toContain(
      '4 org-month(s) carry unclassified Copilot spend — unclassified money is NEVER charged',
    )
    expect(
      deriveRunWarnings({
        enterprisesRun: 1,
        enterprisesErrored: 0,
        enterprisesSkippedNoCredential: 0,
        orgsExemptSkipped: 1,
        orgRowsWritten: 0,
        unsettledOrgMonths: 0,
        unclassifiedOrgMonths: 0,
      }),
    ).toEqual([])
  })
})
