import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { runReconcileEngine } from '../reconciliation/engine'
import { ADAPTER_FACTORIES } from '../reconciliation/adapters/registry'
import { resolveOrgCredential, resolveEnterpriseCredential } from '../reconciliation/credentials'
import { runCopilotBillWriter, monthStartIso } from './copilot-bill'
import { resolveCopilotRatePlan } from '../governance/copilot-rate-plan'
import {
  GOV_RECONCILIATION_EPSILON_USD,
  GOV_RECONCILIATION_LAG_BUFFER_HOURS,
  resolveGovernanceSettings,
} from '../utils/governance-settings'
import { describeError } from '../utils/redact-probe-error'
import { failureClass } from './copilot-pool-bill'
import {
  GITHUB_USAGE_PULL_REACH_DAYS,
  githubUsageSource,
  pullCoversRecentWindow,
  recordSourceObserved,
} from '../usage/source-observation'

type Db = PostgresJsDatabase<typeof schema>

export interface ReconcileSyncResult {
  scopesConsidered: number
  scopesRun: number
  scopesSkippedNoAdapter: number
  scopesSkippedNoCredential: number
  scopesErrored: number
  partsFailed: number
  firstPartFailure?: string
  rowsWritten: number
  copilotFlatRows: number
  copilotOverageRows: number
  copilotSeatsCarriedUnmapped: number
  over: number
  under: number
  matched: number
  skippedInvalid: number
  skippedUnresolved: number
  copilotSeatRowsPruned: number
  copilotSeatPrunesDeferred: number
  githubAppCredentialScopes: number
  githubPatCredentialScopes: number
  githubCredentialMirrorWarnings: number
  copilotSeatPagesCapped: number
  copilotSeatPageShort: number
  copilotSeatOrgsUnavailable: number
  copilotSeatRosterIncomplete: number
  copilotRowsSuperseded: number
  copilotGroupsHeld: number
  copilotLoginDaysUnasserted: number
  copilotBillingSplitDays: number
  copilotBillingHeldDays: number
  copilotBillingFallbackDays: number
  copilotBillingCallsDeferred: number
  copilotBillingPermissionDenied: number
  copilotBillingUnresolvedDays: number
  copilotBillingUnresolvedUsd: number
}

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function daysBefore(now: Date, n: number): string {
  const d = new Date(now)
  d.setUTCDate(d.getUTCDate() - n)
  return utcDay(d)
}

// why(provider): GitHub settles a day within two full UTC days after it closes, so the 06 UTC run re-reads from D-4.
export function githubSyncWindow(now: Date): { startDate: string; endDate: string } {
  // why(provider): D-4 rather than D-3, so one missed 06:00 run still pulls every day settled.
  return { startDate: daysBefore(now, now.getUTCHours() === 6 ? 4 : 1), endDate: utcDay(now) }
}

export async function runReconciliationSync(
  db: Db,
  opts?: { now?: Date; runId?: string | null },
): Promise<ReconcileSyncResult> {
  const now = opts?.now ?? new Date()
  const runId = opts?.runId ?? null
  const endDate = utcDay(now)
  const startDate = daysBefore(now, 1)

  const dials = await resolveGovernanceSettings(db, [
    GOV_RECONCILIATION_EPSILON_USD,
    GOV_RECONCILIATION_LAG_BUFFER_HOURS,
  ])
  const epsilonUsd = dials[GOV_RECONCILIATION_EPSILON_USD]
  const lagBufferHours = dials[GOV_RECONCILIATION_LAG_BUFFER_HOURS]

  const result: ReconcileSyncResult = {
    scopesConsidered: 0,
    scopesRun: 0,
    scopesSkippedNoAdapter: 0,
    scopesSkippedNoCredential: 0,
    scopesErrored: 0,
    partsFailed: 0,
    rowsWritten: 0,
    copilotFlatRows: 0,
    copilotOverageRows: 0,
    copilotSeatsCarriedUnmapped: 0,
    over: 0,
    under: 0,
    matched: 0,
    skippedInvalid: 0,
    skippedUnresolved: 0,
    copilotSeatRowsPruned: 0,
    copilotSeatPrunesDeferred: 0,
    githubAppCredentialScopes: 0,
    githubPatCredentialScopes: 0,
    githubCredentialMirrorWarnings: 0,
    copilotSeatPagesCapped: 0,
    copilotSeatPageShort: 0,
    copilotSeatOrgsUnavailable: 0,
    copilotSeatRosterIncomplete: 0,
    copilotRowsSuperseded: 0,
    copilotGroupsHeld: 0,
    copilotLoginDaysUnasserted: 0,
    copilotBillingSplitDays: 0,
    copilotBillingHeldDays: 0,
    copilotBillingFallbackDays: 0,
    copilotBillingCallsDeferred: 0,
    copilotBillingPermissionDenied: 0,
    copilotBillingUnresolvedDays: 0,
    copilotBillingUnresolvedUsd: 0,
  }

  const orgs = await db.execute<{ external_org_id: string }>(sql`
    SELECT external_org_id FROM provider_org
    WHERE provider = 'anthropic' AND reconciliation_mode = 'reconciled'
    ORDER BY external_org_id
  `)
  for (const o of orgs) {
    result.scopesConsidered += 1
    const factory = ADAPTER_FACTORIES.anthropic
    if (!factory) {
      result.scopesSkippedNoAdapter += 1
      continue
    }
    const credential = await resolveOrgCredential(db, {
      provider: 'anthropic',
      externalOrgId: o.external_org_id,
    })
    if (!credential) {
      result.scopesSkippedNoCredential += 1
      continue
    }
    try {
      const adapter = factory(db, {
        externalRef: o.external_org_id,
        credential,
        apiKind: credential.apiKind ?? null,
      })
      const lines = await adapter.pull({ startDate, endDate })
      const r = await runReconcileEngine(db, lines, { now, runId, epsilonUsd, lagBufferHours })
      result.rowsWritten += r.recordsWritten
      result.over += r.over
      result.under += r.under
      result.matched += r.matched
      result.skippedInvalid += r.skippedInvalid
      result.skippedUnresolved += r.skippedUnresolved
      result.scopesRun += 1
    } catch (err) {
      result.scopesErrored += 1
      console.warn(`[reconciliation-sync] anthropic scope ${o.external_org_id} failed: ${describeError(err)}`)
    }
  }

  const ents = await db.execute<{
    id: string
    external_id: string
  }>(sql`
    SELECT id::text AS id, external_id FROM provider_enterprise
    WHERE provider = 'github' AND reconciliation_mode = 'reconciled'
    ORDER BY external_id
  `)
  for (const e of ents) {
    result.scopesConsidered += 1
    const factory = ADAPTER_FACTORIES.github
    if (!factory) {
      result.scopesSkippedNoAdapter += 1
      continue
    }
    let credential
    try {
      credential = await resolveEnterpriseCredential(db, {
        provider: 'github',
        externalId: e.external_id,
      })
    } catch (err) {
      result.scopesErrored += 1
      console.warn(`[reconciliation-sync] github credential resolve failed for ${e.external_id}: ${describeError(err)}`)
      continue
    }
    if (!credential) {
      result.scopesSkippedNoCredential += 1
      continue
    }
    if (credential.kind === 'github-app') result.githubAppCredentialScopes += 1
    else result.githubPatCredentialScopes += 1
    if (credential.appKeyMirrorWarning) result.githubCredentialMirrorWarnings += 1
    try {
      const adapter = factory(db, { externalRef: e.external_id, credential })
      const window = { ...githubSyncWindow(now), now }
      // why(invariant): the adapter states which login-days it fetched whole, so the engine replaces only those and holds the rest (copilot-day-correction.md).
      const pulled = adapter.pullWithAssertions
        ? await adapter.pullWithAssertions(window)
        : { lines: await adapter.pull(window), assertions: undefined }
      const r = await runReconcileEngine(db, pulled.lines, {
        now,
        runId,
        epsilonUsd,
        lagBufferHours,
        assertions: pulled.assertions,
      })
      result.copilotRowsSuperseded += r.superseded
      result.copilotGroupsHeld += r.held
      result.copilotLoginDaysUnasserted += r.unasserted
      const billing = 'billing' in pulled ? pulled.billing : undefined
      if (billing) {
        result.copilotBillingSplitDays += billing.splitPersonDays
        result.copilotBillingHeldDays += billing.heldPersonDays
        result.copilotBillingFallbackDays += billing.fallbackPersonDays
        result.copilotBillingCallsDeferred += billing.deferredCalls
        if (billing.permissionDenied) result.copilotBillingPermissionDenied += 1
        result.copilotBillingUnresolvedDays += billing.unresolved.length
        result.copilotBillingUnresolvedUsd += billing.unresolved.reduce((n, u) => n + u.usd, 0)
      }
      if (pullCoversRecentWindow({ startingAt: window.startDate, endingAt: window.endDate }, GITHUB_USAGE_PULL_REACH_DAYS)) {
        await recordSourceObserved(db, 'pull', githubUsageSource(e.external_id))
      }
      result.rowsWritten += r.recordsWritten
      result.over += r.over
      result.under += r.under
      result.matched += r.matched
      result.skippedInvalid += r.skippedInvalid
      result.skippedUnresolved += r.skippedUnresolved
      result.scopesRun += 1

      try {
        const ratePlan = await resolveCopilotRatePlan(db, {
          providerEnterpriseId: e.id,
          periodMonth: monthStartIso(now),
        })
        const bill = await runCopilotBillWriter(db, {
          enterpriseSlug: e.external_id,
          // why(security): pass the whole resolved credential so a GitHub App private key is never handed to withPat as a Bearer token
          credential,
          now,
          flatSeatPriceUsd: ratePlan.flatSeatPriceUsd,
        })
        result.copilotSeatRowsPruned += bill.prunedRows
        if (bill.pruneDeferred) result.copilotSeatPrunesDeferred += 1
        result.rowsWritten += bill.flatRowsWritten + bill.overageRowsWritten
        result.copilotFlatRows += bill.flatRowsWritten
        result.copilotOverageRows += bill.overageRowsWritten
        result.copilotSeatsCarriedUnmapped += bill.seatsCarriedUnmapped
        if (bill.seatPagesCapped) result.copilotSeatPagesCapped += 1
        if (bill.seatPageShort) result.copilotSeatPageShort += 1
        result.copilotSeatOrgsUnavailable += bill.seatOrgsUnavailable
        if (bill.seatRosterIncomplete) result.copilotSeatRosterIncomplete += 1
      } catch (err) {
        result.partsFailed += 1
        result.firstPartFailure ??= `Copilot seat bill of ${e.external_id}: ${failureClass(err)}`
        console.warn(`[reconciliation-sync] copilot bill writer ${e.external_id} failed: ${describeError(err)}`)
      }
    } catch (err) {
      result.scopesErrored += 1
      console.warn(`[reconciliation-sync] github scope ${e.external_id} failed: ${describeError(err)}`)
    }
  }

  return result
}
