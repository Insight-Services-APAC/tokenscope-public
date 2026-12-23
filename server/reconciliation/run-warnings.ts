import { sql, type SQL } from 'drizzle-orm'

// why(invariant): only a provider account or enterprise that errored, or a part a worker counts in partsFailed, counts as part of the run failing; the other warnings can be normal for weeks, and an alert that is always on is ignored.
export const partlyFailedSql = (result: SQL): SQL =>
  sql`COALESCE(jsonb_path_exists(${result}, '$ ? (@.scopesErrored > 0 || @.enterprisesErrored > 0 || @.partsFailed > 0)'), FALSE)`

export function deriveRunWarnings(result: unknown): string[] {
  if (!result || typeof result !== 'object') return []
  const r = result as Record<string, unknown>
  const num = (k: string): number =>
    typeof r[k] === 'number' && Number.isFinite(r[k]) ? (r[k] as number) : 0
  const warnings: string[] = []
  if (num('partsFailed') > 0) {
    const first = typeof r.firstPartFailure === 'string' ? `; first: ${r.firstPartFailure}` : ''
    warnings.push(`${num('partsFailed')} part(s) of the run failed${first}`)
  }
  if (num('scopesErrored') > 0) warnings.push(`${num('scopesErrored')} scope(s) errored`)
  if (num('scopesSkippedNoCredential') > 0)
    warnings.push(`${num('scopesSkippedNoCredential')} scope(s) missing credentials`)
  if (num('scopesSkippedNoAdapter') > 0)
    warnings.push(`${num('scopesSkippedNoAdapter')} scope(s) without a registered adapter`)
  if (num('resolversErrored') > 0)
    warnings.push(`${num('resolversErrored')} identity resolver(s) errored`)
  if (num('skippedInvalid') > 0)
    warnings.push(`${num('skippedInvalid')} line(s) skipped as invalid`)
  if (num('skippedUnresolved') > 0)
    warnings.push(`${num('skippedUnresolved')} line(s) skipped (teammate unresolved)`)
  if (num('githubCredentialMirrorWarnings') > 0)
    warnings.push(
      `${num('githubCredentialMirrorWarnings')} enterprise(s) silently using PAT mode despite an App key`,
    )
  if (num('copilotSeatPagesCapped') > 0)
    warnings.push(
      `${num('copilotSeatPagesCapped')} enterprise(s) hit the seat pagination cap — roster truncated, seat counts understated`,
    )
  if (num('copilotSeatPageShort') > 0)
    warnings.push(
      `${num('copilotSeatPageShort')} enterprise(s) ended the seat pull on a short page — roster may be incomplete`,
    )
  if (num('copilotSeatRosterIncomplete') > 0)
    warnings.push(
      `${num('copilotSeatRosterIncomplete')} enterprise(s) returned an incomplete seat roster — seat counts understated and the seat prune was skipped`,
    )
  if (num('copilotSeatOrgsUnavailable') > 0)
    warnings.push(
      `${num('copilotSeatOrgsUnavailable')} Copilot license org(s) could not be read — roster UNKNOWN (App not installed / pull failed); the seat prune was skipped`,
    )
  if (num('enterprisesErrored') > 0) {
    const reasons = typeof r.failureReasons === 'string' ? r.failureReasons : ''
    const statuses = typeof r.readFailureStatuses === 'string' ? r.readFailureStatuses : ''
    const cause = reasons ? ` (${reasons})` : statuses ? ` (failed reads include HTTP ${statuses})` : ''
    warnings.push(
      `${num('enterprisesErrored')} credential, read or save failure(s): pooled chargeback may be stale or under-booked until re-run${cause}`,
    )
  }
  if (num('enterprisesSkippedNoCredential') > 0)
    warnings.push(
      `${num('enterprisesSkippedNoCredential')} enterprise(s) skipped with no wired credential — pooled bill not read`,
    )
  if (num('unsettledOrgMonths') > 0)
    warnings.push(
      `${num('unsettledOrgMonths')} org-month(s) unsettled (usage present but no licence charge read) — licence cost missing from pooled chargeback`,
    )
  if (num('unclassifiedOrgMonths') > 0)
    warnings.push(
      `${num('unclassifiedOrgMonths')} org-month(s) carry unclassified Copilot spend — unclassified money is NEVER charged`,
    )
  if (num('nonConnectedOrgs') > 0)
    warnings.push(
      `${num('nonConnectedOrgs')} GitHub org(s) are not connected (mislinked/stale/not-installed/suspended/not-onboarded/coverage-unknown) — see the admin Reconciliation → Providers Coverage column`,
    )
  if (num('censusUnknownEnterprises') > 0)
    warnings.push(
      `${num('censusUnknownEnterprises')} GitHub enterprise(s) have no denominator this pass (census unavailable/capped/stale) — coverage completeness cannot be claimed`,
    )
  if (num('coverageComputeErrors') > 0)
    warnings.push(
      `${num('coverageComputeErrors')} enterprise(s) failed a coverage compute (our side, not a classified provider state) — coverage may be stale until re-run`,
    )
  return warnings
}
