import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import {
  classifyOrgCoverage,
  summariseEnterpriseCoverage,
  type CoverageState,
  type EnterpriseCoverageSummary,
  type OrgInstallationState,
} from './coverage'
import { resolveEnterpriseCredential, MissingGithubAppKeyError } from './credentials'
import { GithubAppAuth } from './adapters/github-app-auth'
import { GithubCopilotClient } from './adapters/github-client'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface CoverageEnterpriseRow {
  enterpriseId: string
  externalId: string
  githubAppId: string | null
}

export type CensusUnavailableReason =
  | 'not-app-mode'
  | 'no-credential'
  | 'key-malformed'
  | 'capability-denied'
  | 'capability-unknown'

export interface EnterpriseCoverageCensus {
  available: boolean
  capped: boolean
  reason: CensusUnavailableReason | null
  orgCount: number | null
}

export interface OrgCoverageObservation {
  org: string
  state: CoverageState
  providerOrgId: string | null
}

export interface EnterpriseCoverageResult {
  enterpriseId: string
  externalId: string
  census: EnterpriseCoverageCensus
  orgs: OrgCoverageObservation[]
  summary: EnterpriseCoverageSummary
  probesCapped: boolean
}

export type CapabilityProbeResult =
  | { status: 'granted'; organizations: Array<{ id: number; login: string }>; capped: boolean }
  | { status: 'denied' }
  | { status: 'unknown'; reason: string }

function extractUpstreamStatus(err: unknown): number | null {
  const e = err as { data?: { status?: number; detail?: string } } | null
  const detail = String(e?.data?.detail ?? '')
  const m = /HTTP (\d{3})/.exec(detail)
  if (m) return Number(m[1])
  return typeof e?.data?.status === 'number' ? e.data.status : null
}

export async function probeInstallableOrganizationsCapability(
  client: Pick<GithubCopilotClient, 'listInstallableOrganizations'>,
): Promise<CapabilityProbeResult> {
  try {
    const result = await client.listInstallableOrganizations()
    return { status: 'granted', organizations: result.organizations, capped: result.pagesCapped }
  } catch (err) {
    const status = extractUpstreamStatus(err)
    if (status === 401 || status === 403) return { status: 'denied' }
    const msg = err instanceof Error ? err.message : String(err)
    return { status: 'unknown', reason: status != null ? `HTTP ${status}` : msg.slice(0, 200) }
  }
}

const MAX_ORG_PROBES_PER_PASS = 500

interface KnownOrgRow {
  providerOrgId: string
  linkedEnterpriseId: string | null
  costOwningUnitId: string | null
}

async function loadKnownOrgRows(db: Db, enterpriseId: string, censusLogins: string[]): Promise<Map<string, KnownOrgRow>> {
  const loginsArray =
    censusLogins.length > 0
      ? sql`ARRAY[${sql.join(censusLogins.map((l) => sql`${l}`), sql`, `)}]::text[]`
      : sql`ARRAY[]::text[]`
  const rows = await db.execute<{
    id: string
    org_login: string
    provider_enterprise_id: string | null
    cost_owning_unit_id: string | null
  }>(sql`
    SELECT id::text AS id,
           lower(external_org_id) AS org_login,
           provider_enterprise_id::text AS provider_enterprise_id,
           cost_owning_unit_id::text AS cost_owning_unit_id
    FROM provider_org
    WHERE provider = 'github'
      AND (
        provider_enterprise_id = ${enterpriseId}::uuid
        OR lower(external_org_id) = ANY(${loginsArray})
      )
  `)
  const map = new Map<string, KnownOrgRow>()
  for (const r of rows) {
    map.set(r.org_login, {
      providerOrgId: r.id,
      linkedEnterpriseId: r.provider_enterprise_id,
      costOwningUnitId: r.cost_owning_unit_id,
    })
  }
  return map
}

async function loadCoverageObservationTimes(db: Db, enterpriseId: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ org_login: string; observed_at: string }>(sql`
    SELECT lower(org_login) AS org_login, observed_at::text AS observed_at
    FROM provider_org_coverage
    WHERE provider_enterprise_id = ${enterpriseId}::uuid
  `)
  return new Map(rows.map((r) => [r.org_login, new Date(r.observed_at).getTime()]))
}

async function probeOrgInstallation(appAuth: GithubAppAuth, org: string): Promise<OrgInstallationState> {
  try {
    const detail = await appAuth.orgInstallationDetail(org)
    return detail.status
  } catch (err) {
    consola.warn(`[github-coverage] installation probe failed for org '${org}': ${err instanceof Error ? err.message : String(err)}`)
    return 'probe-failed'
  }
}

export interface ComputeCoverageOpts {
  resolveCredential?: typeof resolveEnterpriseCredential
  buildClient?: (args: { externalId: string; appId: string; value: string }) => {
    client: Pick<GithubCopilotClient, 'listInstallableOrganizations'>
    appAuth: GithubAppAuth
  }
  maxOrgProbes?: number
}

export async function computeEnterpriseCoverage(
  db: Db,
  ent: CoverageEnterpriseRow,
  opts: ComputeCoverageOpts = {},
): Promise<EnterpriseCoverageResult> {
  const resolveCredential = opts.resolveCredential ?? resolveEnterpriseCredential
  const maxProbes = opts.maxOrgProbes ?? MAX_ORG_PROBES_PER_PASS
  const base = { enterpriseId: ent.enterpriseId, externalId: ent.externalId }

  const appMode = !!ent.githubAppId?.trim()
  if (!appMode) {
    return {
      ...base,
      census: { available: false, capped: false, reason: 'not-app-mode', orgCount: null },
      orgs: [],
      summary: summariseEnterpriseCoverage([], { censusAvailable: false, censusCapped: false, censusSize: 0 }),
      probesCapped: false,
    }
  }

  let credential
  try {
    credential = await resolveCredential(db, { provider: 'github', externalId: ent.externalId })
  } catch (err) {
    if (err instanceof MissingGithubAppKeyError) {
      return {
        ...base,
        census: { available: false, capped: false, reason: 'no-credential', orgCount: null },
        orgs: [],
        summary: summariseEnterpriseCoverage([], { censusAvailable: false, censusCapped: false, censusSize: 0 }),
        probesCapped: false,
      }
    }
    throw err
  }
  if (!credential || credential.kind !== 'github-app' || !credential.appId) {
    return {
      ...base,
      census: { available: false, capped: false, reason: 'no-credential', orgCount: null },
      orgs: [],
      summary: summariseEnterpriseCoverage([], { censusAvailable: false, censusCapped: false, censusSize: 0 }),
      probesCapped: false,
    }
  }
  const appId = credential.appId
  const credentialValue = credential.value

  let appAuth: GithubAppAuth
  let client: Pick<GithubCopilotClient, 'listInstallableOrganizations'>
  try {
    if (opts.buildClient) {
      const built = opts.buildClient({ externalId: ent.externalId, appId, value: credentialValue })
      appAuth = built.appAuth
      client = built.client
    } else {
      appAuth = new GithubAppAuth(appId, credentialValue)
      client = GithubCopilotClient.withApp(ent.externalId, appAuth)
    }
  } catch (err) {
    if (/^github-app-auth:/.test(String((err as Error)?.message ?? ''))) {
      return {
        ...base,
        census: { available: false, capped: false, reason: 'key-malformed', orgCount: null },
        orgs: [],
        summary: summariseEnterpriseCoverage([], { censusAvailable: false, censusCapped: false, censusSize: 0 }),
        probesCapped: false,
      }
    }
    throw err
  }

  const capability = await probeInstallableOrganizationsCapability(client)
  const censusAvailable = capability.status === 'granted'
  const censusLogins = capability.status === 'granted' ? capability.organizations.map((o) => o.login.toLowerCase()) : []
  const censusSet = new Set(censusLogins)

  const known = await loadKnownOrgRows(db, ent.enterpriseId, censusLogins)

  const observedAt = await loadCoverageObservationTimes(db, ent.enterpriseId)
  const universe = [...new Set([...censusLogins, ...known.keys()])].sort((a, b) => {
    const aTime = observedAt.get(a)
    const bTime = observedAt.get(b)
    if (aTime == null && bTime != null) return -1
    if (aTime != null && bTime == null) return 1
    if (aTime !== bTime) return (aTime ?? 0) - (bTime ?? 0)
    return a.localeCompare(b)
  })

  let probesCapped = false
  const orgs: OrgCoverageObservation[] = []
  for (const org of universe) {
    if (orgs.length >= maxProbes) {
      probesCapped = true
      break
    }
    const row = known.get(org)
    const installation = await probeOrgInstallation(appAuth, org)
    const state = classifyOrgCoverage({
      providerOrgId: row?.providerOrgId ?? null,
      linkedEnterpriseId: row?.linkedEnterpriseId ?? null,
      costOwningUnitId: row?.costOwningUnitId ?? null,
      targetEnterpriseId: ent.enterpriseId,
      censusAvailable,
      inCensus: censusSet.has(org),
      installation,
    })
    orgs.push({ org, state, providerOrgId: row?.providerOrgId ?? null })
  }

  const census: EnterpriseCoverageCensus =
    capability.status === 'granted'
      ? { available: true, capped: capability.capped, reason: null, orgCount: capability.organizations.length }
      : {
          available: false,
          capped: false,
          reason: capability.status === 'denied' ? 'capability-denied' : 'capability-unknown',
          orgCount: null,
        }

  const summary = summariseEnterpriseCoverage(
    orgs.map((o) => o.state),
    {
      censusAvailable: census.available,
      censusCapped: census.capped || probesCapped,
      censusSize: census.orgCount ?? 0,
    },
  )

  return { ...base, census, orgs, summary, probesCapped }
}
