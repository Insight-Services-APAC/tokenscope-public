import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import { computeEnterpriseCoverage, type CoverageEnterpriseRow } from '../reconciliation/github-coverage'
import {
  persistEnterpriseCoverage,
  loadPersistedEnterpriseCoverage,
  type PersistedEnterpriseCoverage,
} from '../reconciliation/coverage-store'
import { reconcileCoverageTransitions } from '../reconciliation/coverage-alerts'
import { describeError } from '../utils/redact-probe-error'

type Db = PostgresJsDatabase<typeof schema>

export interface GithubCoverageSweepResult {
  enterprisesSwept: number
  coverageComputeErrors: number
  nonConnectedOrgs: number
  censusUnknownEnterprises: number
  newAlerts: number
  autoResolved: number
}

async function loadGithubEnterprises(db: Db): Promise<CoverageEnterpriseRow[]> {
  const rows = await db.execute<{ id: string; external_id: string; github_app_id: string | null }>(sql`
    SELECT id::text AS id, external_id, github_app_id
    FROM provider_enterprise WHERE provider = 'github' ORDER BY display_name, id
  `)
  return [...rows].map((r) => ({ enterpriseId: r.id, externalId: r.external_id, githubAppId: r.github_app_id }))
}

export async function runGithubCoverageSweep(
  db: Db,
  opts?: { now?: Date; regionId?: string },
): Promise<GithubCoverageSweepResult> {
  const now = opts?.now ?? new Date()

  const enterprises = await loadGithubEnterprises(db)
  let coverageComputeErrors = 0
  let nonConnectedOrgs = 0
  let censusUnknownEnterprises = 0
  let newAlerts = 0
  let autoResolved = 0

  for (const ent of enterprises) {
    let prior: PersistedEnterpriseCoverage
    try {
      prior = await loadPersistedEnterpriseCoverage(db, ent.enterpriseId, { now })
    } catch (err) {
      coverageComputeErrors += 1
      consola.warn(`[github-coverage-sweep] failed to load prior coverage for '${ent.externalId}': ${describeError(err)}`)
      continue
    }
    let result
    try {
      result = await computeEnterpriseCoverage(db, ent)
    } catch (err) {
      coverageComputeErrors += 1
      consola.warn(`[github-coverage-sweep] compute failed for '${ent.externalId}': ${describeError(err)}`)
      continue
    }

    // why(security): persist and dispatch only logins, uuids and booleans, never a credential or raw error.
    const transitions = await db.transaction(async (tx) => {
      await persistEnterpriseCoverage(tx, result, { now })
      return reconcileCoverageTransitions(tx, ent, prior, result, now)
    })
    nonConnectedOrgs += transitions.nonConnectedOrgs
    newAlerts += transitions.newAlerts
    autoResolved += transitions.autoResolved

    if (!result.census.available) censusUnknownEnterprises += 1
  }

  return { enterprisesSwept: enterprises.length, coverageComputeErrors, nonConnectedOrgs, censusUnknownEnterprises, newAlerts, autoResolved }
}
