import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import type { CoverageState } from './coverage'
import { coverageOrgGapSubject } from '../../shared/inbox/coverage-states'
import type { PersistedEnterpriseCoverage } from './coverage-store'
import type { CoverageEnterpriseRow, EnterpriseCoverageResult } from './github-coverage'

type Db = PostgresJsDatabase<typeof schema>

export interface CoverageTransitionResult {
  nonConnectedOrgs: number
  newAlerts: number
  autoResolved: number
}

const COVERAGE_HREF = '/admin/reconciliation?tab=providers#enterprises'

function coveragePrefix(enterpriseId: string): string {
  return `github-coverage:${enterpriseId}:`
}

async function reportOrgGap(db: Db, ent: CoverageEnterpriseRow, org: string, state: CoverageState, now: Date): Promise<number> {
  const r = await reportCondition(
    db,
    'github-coverage-gap',
    { key: `${coveragePrefix(ent.enterpriseId)}org:${org}` },
    {
      line: coverageOrgGapSubject(org, ent.externalId, state),
      href: COVERAGE_HREF,
      kind: 'org-gap',
      enterpriseId: ent.enterpriseId,
      enterpriseExternalId: ent.externalId,
      org,
      state,
      detectedAt: now.toISOString(),
      hint: 'Admin, Reconciliation, Providers, Coverage column: edit, discover, delete or recheck the organisation there.',
    },
  )
  return r.opened ? 1 : 0
}

async function reportCapabilityLoss(db: Db, ent: CoverageEnterpriseRow, result: EnterpriseCoverageResult, now: Date): Promise<number> {
  const r = await reportCondition(
    db,
    'github-coverage-gap',
    { key: `${coveragePrefix(ent.enterpriseId)}census` },
    {
      line: `GitHub enterprise-org coverage for '${ent.externalId}' can no longer be determined (${result.census.reason ?? 'unknown'})`,
      href: COVERAGE_HREF,
      kind: 'capability-loss',
      enterpriseId: ent.enterpriseId,
      enterpriseExternalId: ent.externalId,
      reason: result.census.reason,
      detectedAt: now.toISOString(),
      hint: 'Grant the reconciliation App "Enterprise organization installations: read", or check its App key, then Recheck from Admin, Reconciliation, Providers.',
    },
  )
  return r.opened ? 1 : 0
}

export async function reconcileCoverageTransitions(
  db: Db,
  ent: CoverageEnterpriseRow,
  prior: PersistedEnterpriseCoverage,
  current: EnterpriseCoverageResult,
  now: Date,
): Promise<CoverageTransitionResult> {
  const runStarted = await startRun(db)
  let nonConnectedOrgs = 0
  let newAlerts = 0

  const priorCensusAvailable = prior.census.available && !prior.census.stale
  if (priorCensusAvailable && !current.census.available) newAlerts += await reportCapabilityLoss(db, ent, current, now)
  for (const org of current.orgs) {
    if (org.state === 'connected') continue
    nonConnectedOrgs += 1
    newAlerts += await reportOrgGap(db, ent, org.org, org.state, now)
  }

  const prefix = coveragePrefix(ent.enterpriseId)
  let autoResolved = 0
  if (current.census.available) {
    autoResolved += await clearUnseen(db, 'github-coverage-gap', runStarted, { prefix: `${prefix}census` })
    autoResolved += await clearUnseen(db, 'github-coverage-gap', runStarted, { prefix: `${prefix}org:` })
  }
  return { nonConnectedOrgs, newAlerts, autoResolved }
}
