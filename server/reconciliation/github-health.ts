import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { resolveEnterpriseCredential, MissingGithubAppKeyError } from './credentials'
import { GithubCopilotClient } from './adapters/github-client'
import { GithubAppAuth, type FetchLike } from './adapters/github-app-auth'
import { resolveGithubRoster, resolveGithubSelfOnlyLogins } from './adapters/github'
import { resilientFetch, type ResilientFetchOptions } from '../utils/resilient-fetch'
import type { CredentialKind } from './credentials'
import { loadPersistedEnterpriseCoverage } from './coverage-store'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface GithubEnterpriseRow {
  enterpriseId: string
  externalId: string
  githubAppId: string | null
}

export type HealthColor = 'green' | 'amber' | 'red'

export type StageReason =
  | 'no-credential'
  | 'key-malformed'
  | 'not-installed'
  | 'no-license-orgs'
  | 'auth-failed'
  | 'egress-blocked'
  | 'rate-limited'
  | 'not-ready'
  | 'upstream-error'
  | 'probe-window-exceeded'
  | 'probe-internal-error'

export type GithubVerdict =
  | 'healthy'
  | 'no-teammate-match'
  | 'metrics-empty'
  | 'upstream-transient'
  | 'probe-error'
  | 'no-license-orgs'
  | 'auth-failed'
  | 'egress-blocked'
  | 'not-installed'
  | 'key-malformed'
  | 'no-credential'

export type StageHint = 'org-admin-read-denied'

export interface StageResult {
  ok: boolean
  reason?: StageReason
}
export interface LicensesStage extends StageResult {
  count?: number
  rosterMatched?: number
  selfClaimed?: number
  hint?: StageHint
}
export interface MetricsStage extends StageResult {
  recordCount?: number
  matchedRecords?: number
  skipped?: boolean
}

export interface GithubEnterpriseHealth {
  enterpriseId: string
  externalId: string
  credentialKind: CredentialKind
  keyPresent: boolean
  probeDay: string
  stages: {
    credential: StageResult
    appAuth?: StageResult
    licenses: LicensesStage
    metrics: MetricsStage
  }
  verdict: GithubVerdict
  color: HealthColor
  coverage: CoverageStage
}

export interface CoverageStage {
  available: boolean
  capped: boolean
  reason: string | null
  denominator: number | null
  connected: number
  nonConnected: number
  stale: boolean
  observedAt: string | null
}

export function classifyGithubHealthError(err: unknown, mode: CredentialKind): StageReason {
  const e = err as {
    code?: string
    message?: string
    name?: string
    issues?: unknown
    data?: { status?: number; detail?: string; type?: string }
  } | null

  if (err instanceof MissingGithubAppKeyError) return 'no-credential'
  const msg = String(e?.message ?? '')
  if (/^github-app-auth:/.test(msg)) return 'key-malformed'

  if (e?.data?.type === GITHUB_SAML_TYPE) return 'auth-failed'

  if (String(e?.code ?? '') === 'PROBE_WINDOW_EXCEEDED') return 'probe-window-exceeded'

  if (err instanceof SyntaxError || e?.name === 'ZodError' || Array.isArray(e?.issues)) {
    return 'upstream-error'
  }

  const detail = String(e?.data?.detail ?? '')
  if (/report not ready|report_day .* != requested/.test(detail)) return 'not-ready'

  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'egress-blocked'
  const code = String(e?.code ?? '')
  const surface = `${code} ${msg}`
  if (/ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|getaddrinfo|socket hang up|network|TLS|certificate|self[- ]signed|timed? ?out|aborted/i.test(surface)) {
    return 'egress-blocked'
  }

  let status = NaN
  const m = /HTTP (\d{3})/.exec(detail)
  if (m) status = Number(m[1])
  if (!Number.isFinite(status) && typeof e?.data?.status === 'number') status = e.data.status
  if (Number.isFinite(status)) {
    if (status === 404) {
      // why(provider): GitHub 404s a PAT that lacks scope or SSO authorisation; only an App has an installation to be missing.
      return mode === 'github-app' ? 'not-installed' : 'auth-failed'
    }
    if (status === 401 || status === 403) return 'auth-failed'
    if (status === 429) return 'rate-limited'
    if (status >= 500) return 'upstream-error'
  }
  if (mode === 'github-app' && /no install|not accessible/i.test(detail)) return 'not-installed'
  return 'upstream-error'
}

const GITHUB_UPSTREAM_TYPE = 'https://tokenscope.example.com/errors/github-upstream'
const GITHUB_SAML_TYPE = 'https://tokenscope.example.com/errors/github-saml'

export function isSamlEndpointError(err: unknown): boolean {
  const e = err as { data?: { type?: string; detail?: string } } | null
  const type = e?.data?.type
  if (type === GITHUB_SAML_TYPE) return true
  if (type === GITHUB_UPSTREAM_TYPE) return /externalIdentities/.test(String(e?.data?.detail ?? ''))
  return false
}

export function githubProbeDay(now: Date): string {
  const d = new Date(now.getTime())
  d.setUTCDate(d.getUTCDate() - 2)
  return d.toISOString().slice(0, 10)
}

export const PROBE_FETCH_OPTS: ResilientFetchOptions = { timeoutMs: 8_000, retries: 0 }
const STAGE_DEADLINE_MS = 20_000

async function withDeadline<T>(p: Promise<T>, ms: number, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const gate = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error(`github health probe: ${stage} exceeded the ${ms} ms probe window (backstop)`), { code: 'PROBE_WINDOW_EXCEEDED' })),
      ms,
    )
  })
  try {
    return await Promise.race([p, gate])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface HealthProbeClient {
  listSamlIdentities?: (org: string) => Promise<Array<{ login: string }>>
  listOrgCopilotSeats?: (org: string) => Promise<Array<{ login: string }>>
  getUserDailyCredits?: (day: string) => Promise<Array<{ login: string }>>
  listSeats?: () => Promise<Array<{ assignee: { login: string } }>>
  getAiCreditUsage?: (
    login: string,
    date: { year: number; month: number; day: number },
  ) => Promise<{ usageItems?: unknown[] }>
}

export type ProbeClientFactory = (args: {
  externalId: string
  kind: CredentialKind
  value: string
  appId?: string
}) => HealthProbeClient

const realProbeClient: ProbeClientFactory = ({ externalId, kind, value, appId }) => {
  if (kind === 'github-app') {
    const probeFetch: FetchLike = (url, init) => resilientFetch(url, init, PROBE_FETCH_OPTS)
    return GithubCopilotClient.withApp(
      externalId,
      new GithubAppAuth(appId!, value, probeFetch),
      PROBE_FETCH_OPTS,
    ) as HealthProbeClient
  }
  return GithubCopilotClient.withPat(externalId, value, PROBE_FETCH_OPTS) as HealthProbeClient
}

async function listOnboardedLicenseOrgs(db: Db, enterpriseRef: string): Promise<string[]> {
  const rows = await db.execute<{ org: string }>(sql`
    SELECT po.external_org_id AS org
    FROM provider_org po
    JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    WHERE po.provider = 'github' AND lower(pe.external_id) = lower(${enterpriseRef})
    ORDER BY po.external_org_id
  `)
  return rows.map((r) => r.org)
}

async function chooseRepresentativeLicenseOrg(
  client: HealthProbeClient,
  orgs: string[],
  deadlineMs: number,
  stage: string,
): Promise<string> {
  const first = orgs[0]!
  if (orgs.length === 1 || !client.listOrgCopilotSeats) return first
  for (const org of orgs) {
    try {
      const seats = await withDeadline(client.listOrgCopilotSeats(org), deadlineMs, stage)
      if (seats.length > 0) return org
    } catch {
      // Not confirmed seat-bearing — skip this org. A real systemic failure (egress/auth) will
      // re-surface on the chosen org's externalIdentities read below and classify there.
    }
  }
  return first
}

export interface ComputeGithubHealthOpts {
  now?: Date
  resolveCredential?: typeof resolveEnterpriseCredential
  probeClient?: ProbeClientFactory
  resolveRoster?: (db: Db, enterpriseRef: string) => Promise<Map<string, string>>
  resolveSelfOnly?: (db: Db, enterpriseRef: string) => Promise<Map<string, string>>
  resolveLicenseOrgs?: (db: Db, enterpriseRef: string) => Promise<string[]>
  stageDeadlineMs?: number
}

export async function computeGithubEnterpriseHealthStages(
  db: Db,
  ent: GithubEnterpriseRow,
  opts: ComputeGithubHealthOpts = {},
): Promise<Omit<GithubEnterpriseHealth, 'coverage'>> {
  const now = opts.now ?? new Date()
  const resolveCredential = opts.resolveCredential ?? resolveEnterpriseCredential
  const buildClient = opts.probeClient ?? realProbeClient
  const rosterReader = opts.resolveRoster ?? resolveGithubRoster
  const selfOnlyReader = opts.resolveSelfOnly ?? resolveGithubSelfOnlyLogins
  const licenseOrgsReader = opts.resolveLicenseOrgs ?? listOnboardedLicenseOrgs
  const deadlineMs = opts.stageDeadlineMs ?? STAGE_DEADLINE_MS
  const probeDay = githubProbeDay(now)

  const appMode = !!ent.githubAppId?.trim()
  const credentialKind: CredentialKind = appMode ? 'github-app' : 'github-pat'
  const classify = (err: unknown) => classifyGithubHealthError(err, credentialKind)

  const base = {
    enterpriseId: ent.enterpriseId,
    externalId: ent.externalId,
    credentialKind,
    probeDay,
  }
  const preProbe = (reason: StageReason, keyPresent: boolean, credentialOk = false): Omit<GithubEnterpriseHealth, 'coverage'> => {
    const verdict = verdictForReason(reason)
    return {
      ...base,
      keyPresent,
      stages: {
        credential: credentialOk ? { ok: true } : { ok: false, reason },
        licenses: { ok: false, reason },
        metrics: { ok: false, reason },
      },
      verdict,
      color: colorFor(verdict),
    }
  }

  let client: HealthProbeClient
  try {
    const credential = await resolveCredential(db, { provider: 'github', externalId: ent.externalId })
    if (!credential) return preProbe('no-credential', false)
    client = buildClient({ externalId: ent.externalId, kind: credentialKind, value: credential.value, appId: credential.appId })
  } catch (err) {
    if (err instanceof MissingGithubAppKeyError) return preProbe('no-credential', false)
    if (/^github-app-auth:/.test(String((err as Error)?.message ?? ''))) return preProbe('key-malformed', true)
    return preProbe('probe-internal-error', false)
  }

  let roster: Map<string, string>
  let selfOnly: Map<string, string>
  try {
    roster = await rosterReader(db, ent.externalId)
    selfOnly = await selfOnlyReader(db, ent.externalId)
  } catch {
    return preProbe('probe-internal-error', true, true)
  }
  const verified = new Map([...roster].filter(([login]) => !selfOnly.has(login)))

  const stages: GithubEnterpriseHealth['stages'] = {
    credential: { ok: true },
    licenses: { ok: false },
    metrics: { ok: false },
  }
  if (appMode) stages.appAuth = { ok: false }

  let matchedLogins: string[] = []
  if (appMode) {
    let orgs: string[] = []
    let orgReadFailed = false
    try {
      orgs = await licenseOrgsReader(db, ent.externalId)
    } catch {
      orgReadFailed = true
    }
    if (orgReadFailed) {
      stages.appAuth = { ok: false, reason: 'probe-internal-error' }
      stages.licenses = { ok: false, reason: 'probe-internal-error' }
    } else if (orgs.length === 0) {
      stages.appAuth = { ok: false, reason: 'no-license-orgs' }
      stages.licenses = { ok: false, reason: 'no-license-orgs' }
    } else {
      const probeOrg = await chooseRepresentativeLicenseOrg(client, orgs, deadlineMs, 'org-seats')
      try {
        const logins = (await withDeadline(client.listSamlIdentities!(probeOrg), deadlineMs, 'externalIdentities')).map((i) => i.login)
        stages.appAuth = { ok: true }
        stages.licenses = { ok: true, count: logins.length, rosterMatched: countMatched(logins, verified), selfClaimed: countMatched(logins, selfOnly) }
        matchedLogins = logins.filter((l) => roster.has(l.toLowerCase()))
      } catch (err) {
        const reason = classify(err)
        const endpointReached = isSamlEndpointError(err)
        stages.appAuth = endpointReached ? { ok: true } : { ok: false, reason }
        stages.licenses = { ok: false, reason }
        if (endpointReached && reason === 'auth-failed') stages.licenses.hint = 'org-admin-read-denied'
      }
    }
  } else {
    try {
      const logins = (await withDeadline(client.listSeats!(), deadlineMs, 'seats')).map((s) => s.assignee.login)
      stages.licenses = { ok: true, count: logins.length, rosterMatched: countMatched(logins, verified), selfClaimed: countMatched(logins, selfOnly) }
      matchedLogins = logins.filter((l) => roster.has(l.toLowerCase()))
    } catch (err) {
      stages.licenses = { ok: false, reason: classify(err) }
    }
  }

  const date = { year: Number(probeDay.slice(0, 4)), month: Number(probeDay.slice(5, 7)), day: Number(probeDay.slice(8, 10)) }
  if (
    !stages.licenses.ok &&
    (stages.licenses.reason === 'egress-blocked' ||
      stages.licenses.reason === 'rate-limited' ||
      stages.licenses.reason === 'no-license-orgs' ||
      stages.licenses.reason === 'probe-internal-error')
  ) {
    stages.metrics = { ok: false, skipped: true, reason: stages.licenses.reason }
  } else {
    try {
      if (appMode) {
        const rows = await withDeadline(client.getUserDailyCredits!(probeDay), deadlineMs, 'users-1-day')
        const logins = rows.map((r) => r.login)
        stages.metrics = { ok: true, recordCount: logins.length, matchedRecords: countMatched(logins, verified) }
      } else {
        const probeLogin = matchedLogins.find((l) => verified.has(l.toLowerCase())) ?? matchedLogins[0]
        if (probeLogin) {
          const usage = await withDeadline(client.getAiCreditUsage!(probeLogin, date), deadlineMs, 'ai_credit/usage')
          const n = Array.isArray(usage?.usageItems) ? usage.usageItems.length : 0
          stages.metrics = { ok: true, recordCount: n, matchedRecords: verified.has(probeLogin.toLowerCase()) ? n : 0 }
        } else {
          stages.metrics = { ok: stages.licenses.ok, skipped: true, reason: stages.licenses.ok ? undefined : stages.licenses.reason }
        }
      }
    } catch (err) {
      stages.metrics = { ok: false, reason: classify(err) }
    }
  }

  const verdict = synthesiseVerdict(stages)
  return { ...base, keyPresent: true, stages, verdict, color: colorFor(verdict) }
}

const COVERAGE_STAGE_UNREADABLE: CoverageStage = {
  available: false,
  capped: false,
  reason: null,
  denominator: null,
  connected: 0,
  nonConnected: 0,
  stale: false,
  observedAt: null,
}

async function loadCoverageStage(db: Db, enterpriseId: string): Promise<CoverageStage> {
  try {
    const persisted = await loadPersistedEnterpriseCoverage(db, enterpriseId)
    const nonConnectedCount = persisted.orgs.filter((o) => o.state !== 'connected').length
    const connectedCount = persisted.orgs.filter((o) => o.state === 'connected').length
    return {
      available: persisted.census.available,
      capped: persisted.census.capped,
      reason: persisted.census.reason,
      denominator: persisted.census.available && !persisted.census.capped ? persisted.census.orgCount : null,
      connected: connectedCount,
      nonConnected: nonConnectedCount,
      stale: persisted.census.stale,
      observedAt: persisted.census.observedAt,
    }
  } catch {
    return COVERAGE_STAGE_UNREADABLE
  }
}

export async function computeGithubEnterpriseHealth(
  db: Db,
  ent: GithubEnterpriseRow,
  opts: ComputeGithubHealthOpts = {},
): Promise<GithubEnterpriseHealth> {
  const [stages, coverage] = await Promise.all([
    computeGithubEnterpriseHealthStages(db, ent, opts),
    loadCoverageStage(db, ent.enterpriseId),
  ])
  return { ...stages, coverage }
}

function countMatched(logins: string[], roster: Map<string, string>): number {
  let n = 0
  for (const l of logins) if (roster.has(l.toLowerCase())) n++
  return n
}

function verdictForReason(reason: StageReason | undefined): GithubVerdict {
  switch (reason) {
    case 'no-credential':
      return 'no-credential'
    case 'key-malformed':
      return 'key-malformed'
    case 'not-installed':
      return 'not-installed'
    case 'auth-failed':
      return 'auth-failed'
    case 'egress-blocked':
      return 'egress-blocked'
    case 'no-license-orgs':
      return 'no-license-orgs'
    case 'probe-internal-error':
      return 'probe-error'
    default:
      return 'upstream-transient'
  }
}

export function synthesiseVerdict(stages: GithubEnterpriseHealth['stages']): GithubVerdict {
  for (const s of [stages.credential, stages.appAuth, stages.licenses]) {
    if (s && !s.ok) return verdictForReason(s.reason)
  }
  const m = stages.metrics
  if (!m.ok) return verdictForReason(m.reason)
  if (m.skipped) {
    const lic = stages.licenses
    if ((lic.count ?? 0) > 0 && (lic.rosterMatched ?? 0) === 0) return 'no-teammate-match'
    return 'metrics-empty'
  }
  if ((m.recordCount ?? 0) === 0) return 'metrics-empty'
  if ((m.matchedRecords ?? 0) === 0) return 'no-teammate-match'
  return 'healthy'
}

export function colorFor(verdict: GithubVerdict): HealthColor {
  if (verdict === 'healthy') return 'green'
  if (
    verdict === 'metrics-empty' ||
    verdict === 'no-teammate-match' ||
    verdict === 'no-license-orgs' ||
    verdict === 'upstream-transient' ||
    verdict === 'probe-error'
  ) {
    return 'amber'
  }
  return 'red'
}
