// why(security): returns shapes only, never body values; signed download_links are never reported.
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { AnthropicEnterpriseClient, oneBucketAfter } from '../anthropic/enterprise-client'
import { AnthropicAnalyticsClient } from '../anthropic/client'
import { GithubCopilotClient, type RawUserDailyCreditsPage } from '../reconciliation/adapters/github-client'
import { GithubAppAuth } from '../reconciliation/adapters/github-app-auth'
import { resolveOrgCredential, resolveEnterpriseCredential } from '../reconciliation/credentials'
import type { ResilientFetchOptions } from '../utils/resilient-fetch'
import type { RawPage } from '../utils/raw-page'
import {
  summariseShape,
  compareToBaseline,
  redactRequestParams,
  type ShapeSummary,
  type DriftReport,
  type WireShapeBaseline,
  type ParamPairs,
} from './wire-shape'
import anthropicEnterpriseUsageBaseline from './baselines/anthropic-enterprise-user-usage.json'
import anthropicEnterpriseCostBaseline from './baselines/anthropic-enterprise-user-cost.json'
import anthropicAdminBaseline from './baselines/anthropic-admin-claude-code.json'
import githubAiCreditBaseline from './baselines/github-ai-credit-usage.json'
import githubUserDailyCreditsBaseline from './baselines/github-user-daily-credits.json'

type Db = PostgresJsDatabase<Record<string, unknown>>

// why(perf): each DB read is its own short transaction so none is open across a provider fetch.
export type DbRunner = <T>(fn: (tx: Db) => Promise<T>) => Promise<T>

export type SurfaceId =
  | 'anthropic-enterprise-user-usage'
  | 'anthropic-enterprise-user-cost'
  | 'anthropic-admin-claude-code'
  | 'github-ai-credit-usage'
  | 'github-user-daily-credits'

export const SURFACE_ORDER: SurfaceId[] = [
  'anthropic-enterprise-user-usage',
  'anthropic-enterprise-user-cost',
  'anthropic-admin-claude-code',
  'github-ai-credit-usage',
  'github-user-daily-credits',
]

const NDJSON_RECORDS_KEY = 'ndjson_records'

interface SurfaceMeta {
  label: string
  endpoint: string
  itemsPath: string
  baseline: WireShapeBaseline
  strippingSubtrees: string[]
}

const SURFACES: Record<SurfaceId, SurfaceMeta> = {
  'anthropic-enterprise-user-usage': {
    label: 'Anthropic Enterprise — user_usage_report',
    endpoint: '/v1/organizations/analytics/user_usage_report',
    itemsPath: 'data[]',
    baseline: anthropicEnterpriseUsageBaseline as WireShapeBaseline,
    strippingSubtrees: ['data[].cache_creation'],
  },
  'anthropic-enterprise-user-cost': {
    label: 'Anthropic Enterprise — user_cost_report',
    endpoint: '/v1/organizations/analytics/user_cost_report',
    itemsPath: 'data[]',
    baseline: anthropicEnterpriseCostBaseline as WireShapeBaseline,
    strippingSubtrees: [],
  },
  'anthropic-admin-claude-code': {
    label: 'Anthropic Admin — claude_code usage report',
    endpoint: '/v1/organizations/usage_report/claude_code',
    itemsPath: 'data[]',
    baseline: anthropicAdminBaseline as WireShapeBaseline,
    strippingSubtrees: [
      'data[].model_breakdown[]',
      'data[].model_breakdown[].tokens',
      'data[].model_breakdown[].estimated_cost',
    ],
  },
  'github-ai-credit-usage': {
    label: 'GitHub Copilot — ai_credit/usage (PAT mode)',
    endpoint: '/enterprises/{enterprise}/settings/billing/ai_credit/usage',
    itemsPath: 'usageItems[]',
    baseline: githubAiCreditBaseline as WireShapeBaseline,
    strippingSubtrees: [],
  },
  'github-user-daily-credits': {
    label: 'GitHub Copilot — users-1-day metrics report (App mode)',
    endpoint: '/enterprises/{enterprise}/copilot/metrics/reports/users-1-day',
    itemsPath: `${NDJSON_RECORDS_KEY}[]`,
    baseline: githubUserDailyCreditsBaseline as WireShapeBaseline,
    strippingSubtrees: [],
  },
}

const PROBE_FETCH_OPTS: ResilientFetchOptions = { timeoutMs: 20_000, retries: 0 }

const PROBE_PAGE_LIMIT = 1000

export const PROBE_NDJSON_LINE_LIMIT = 300

export interface WireShapeRequestInfo {
  method: 'GET'
  path: string
  params: ParamPairs
  note: string
}

export interface ProviderErrorInfo {
  status: number
  bodyText: string
  truncated: boolean
}

export interface UndeclaredReport {
  kind: 'undeclared-by-schema' | 'new-since-capture' | 'not-determined'
  paths: string[]
  note: string
}

export interface FreshnessInfo {
  dataRefreshedAt: string | null
  windowEndingAt: string
  coversWindow: boolean | null
  note: string
}

export interface FetchBoundInfo {
  linksAvailable: number
  linksRead: number
  lineLimit: number
  linesRead: number
  linesCapped: boolean
  linesUnparseable: number
  note: string
}

interface SurfaceBase {
  id: SurfaceId
  label: string
  endpoint: string
}

export type LiveSurfaceReport = SurfaceBase &
  (
    | { mode: 'live'; status: 'not-configured'; reason: string }
    | {
        mode: 'live'
        status: 'errored'
        target: string | null
        request: WireShapeRequestInfo | null
        error: ProviderErrorInfo
        durationMs: number
      }
    | {
        mode: 'live'
        status: 'ok'
        target: string | null
        request: WireShapeRequestInfo
        summary: ShapeSummary
        drift: DriftReport
        undeclared: UndeclaredReport
        freshness: FreshnessInfo | null
        fetchBound: FetchBoundInfo | null
        durationMs: number
      }
  )

export interface StoredScanInfo {
  windowDays: number
  rowLimit: number
  rowsScanned: number
  capped: boolean
  source: string
  filter: string
  unfiltered?: UnfilteredCounts
}

export interface UnfilteredCounts {
  rowsForProvider: number
  rowsForEnterprise: number
  note: string
}

const UNFILTERED_NOTE =
  'Read these against "rows scanned". All three zero: the window genuinely holds no rows for this ' +
  'provider. Provider rows above zero and enterprise rows zero: rows exist, but under a different ' +
  'enterprise_ref than the one probed — the probe picks the lowest-sorting registered enterprise. ' +
  'Enterprise rows above zero and rows scanned zero: this enterprise has rows, but none in this ' +
  "surface's lane and payload shape, which is the expected reading when the estate reconciles " +
  'through the other credential mode. The enterprise comparison uses the same exact-match ' +
  'predicate the scan does, so a casing difference shows up here as a mismatch rather than hiding.'

export interface UnobservableReport {
  paths: string[]
  note: string
}

export type StoredSurfaceReport = SurfaceBase &
  (
    | { mode: 'stored'; status: 'not-configured'; reason: string }
    | { mode: 'stored'; status: 'errored'; error: ProviderErrorInfo }
    | {
        mode: 'stored'
        status: 'ok'
        scan: StoredScanInfo
        summary: ShapeSummary
        drift: DriftReport
        undeclared: UndeclaredReport
        defaultedPaths: string[]
        unobservable: UnobservableReport
        durationMs: number
      }
  )

export interface WireShapeReport {
  generatedAt: string
  day: string
  mode: 'live' | 'stored' | 'both'
  note: string
  live: LiveSurfaceReport[]
  stored: StoredSurfaceReport[]
}

export function defaultProbeDay(now: Date = new Date()): string {
  const d = new Date(now.getTime())
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

const REPORT_NOTE =
  'Shape only. No successful response body is returned, stored or logged — only its key paths, ' +
  'types and counts, plus the values described next. Values are listed for low-cardinality string ' +
  'fields whose key names are not on the identity/money denylist and whose values do not look ' +
  'identifying. ONE envelope field is surfaced verbatim by design: data_refreshed_at, under ' +
  '"freshness". It is an org-level export watermark — it names no person and carries no figure — ' +
  'and it is the only honest signal for whether a figure is settled or still being revised, so it ' +
  'is reported once, on purpose, and excluded from the generic value collector. Live calls fetch ' +
  'ONE page and do not follow the pagination cursor, so the counts describe that page; the GitHub ' +
  'App surface is a two-step read (one report envelope, then ONE of the signed NDJSON files it ' +
  'links to, capped at a stated number of lines) and reports its own bound beside it. When a live ' +
  'call FAILS, the provider error body IS shown verbatim (truncated, credentials removed) — a ' +
  'classified reason hides the cause. The stored scan reads PARSED payloads, so it cannot see ' +
  'inside the subtrees each surface lists as unobservable.'

function errorInfo(page: Extract<RawPage, { ok: false }>): ProviderErrorInfo {
  return { status: page.status, bodyText: page.bodyText, truncated: page.truncated }
}

function thrownInfo(err: unknown): ProviderErrorInfo {
  return {
    status: 0,
    bodyText: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    truncated: false,
  }
}

function undeclaredFrom(drift: DriftReport, baseline: WireShapeBaseline): UndeclaredReport {
  if (drift.status === 'no-baseline' || drift.status === 'no-data') {
    return {
      kind: 'not-determined',
      paths: [],
      note:
        drift.status === 'no-data'
          ? 'No rows were observed, so nothing can be said about undeclared fields.'
          : 'No baseline is checked in for this surface.',
    }
  }
  if (baseline.provenance === 'schema-derived') {
    return {
      kind: 'undeclared-by-schema',
      paths: drift.added,
      note:
        'Present in the data and absent from our Zod schema. These are fields TokenScope ' +
        'receives and ignores.',
    }
  }
  return {
    kind: 'new-since-capture',
    paths: drift.added,
    note: `Present in the data and absent from the baseline captured at ${baseline.capturedAt ?? 'an unrecorded time'}.`,
  }
}

function defaultedPathsIn(summary: ShapeSummary, baseline: WireShapeBaseline): string[] {
  const defaulted = new Set(baseline.paths.filter((p) => p.defaulted).map((p) => p.path))
  return summary.paths.map((p) => p.path).filter((p) => defaulted.has(p)).sort()
}

function unobservableIn(meta: SurfaceMeta): UnobservableReport {
  if (meta.strippingSubtrees.length === 0) {
    return {
      paths: [],
      note:
        'Every schema on this surface’s row path is .passthrough(), so an unknown field the ' +
        'provider sent survived into storage and would appear above. Nothing is hidden from this ' +
        'scan by the parse.',
    }
  }
  return {
    paths: [...meta.strippingSubtrees],
    note:
      'The poller stores the PARSED payload, and these subtrees are parsed by a plain z.object ' +
      'that DISCARDS unknown fields. An unknown field nested inside one of them was dropped before ' +
      'storage, so its absence from this scan says nothing about whether the provider sent it. ' +
      'Only the live probe can see into these.',
  }
}

function freshnessFrom(body: unknown, windowEndingAt: string): FreshnessInfo {
  const raw = (body as { data_refreshed_at?: unknown })?.data_refreshed_at
  const dataRefreshedAt = typeof raw === 'string' ? raw : null
  let coversWindow: boolean | null = null
  if (dataRefreshedAt) {
    const refreshed = Date.parse(dataRefreshedAt)
    const windowEnd = Date.parse(windowEndingAt)
    if (Number.isFinite(refreshed) && Number.isFinite(windowEnd)) coversWindow = refreshed >= windowEnd
  }
  return {
    dataRefreshedAt,
    windowEndingAt,
    coversWindow,
    note:
      "Anthropic's published contract states that rows after data_refreshed_at are an incomplete " +
      'tail, and that figures are revised for up to 30 days. A window this marker covers is ' +
      'therefore settled-so-far, not final.',
  }
}

export interface AnthropicOrgTarget {
  externalOrgId: string
  apiKind: 'enterprise-analytics' | 'claude-code-admin'
}

export async function findAnthropicTargets(db: Db): Promise<AnthropicOrgTarget[]> {
  const rows = await db.execute<{ external_org_id: string; api_kind: string }>(sql`
    SELECT DISTINCT ON (api_kind) external_org_id, api_kind
      FROM provider_org
     WHERE provider = 'anthropic'
       AND api_kind IN ('enterprise-analytics', 'claude-code-admin')
     ORDER BY api_kind, external_org_id
  `)
  const out: AnthropicOrgTarget[] = []
  for (const r of rows) {
    if (r.api_kind === 'enterprise-analytics' || r.api_kind === 'claude-code-admin') {
      out.push({ externalOrgId: r.external_org_id, apiKind: r.api_kind })
    }
  }
  return out
}

export async function findGithubEnterprise(db: Db): Promise<string | null> {
  const rows = await db.execute<{ external_id: string }>(sql`
    SELECT external_id
      FROM provider_enterprise
     WHERE provider = 'github'
     ORDER BY external_id
     LIMIT 1
  `)
  return rows[0]?.external_id ?? null
}

export async function findGithubProbeLogin(db: Db, enterpriseSlug: string): Promise<string | null> {
  const rows = await db.execute<{ github_login: string }>(sql`
    SELECT github_login
      FROM teammate_identity_map
     WHERE github_login IS NOT NULL
       AND lower(coalesce(enterprise_slug, '')) = lower(${enterpriseSlug})
     ORDER BY github_login
     LIMIT 1
  `)
  return rows[0]?.github_login ?? null
}

function notConfigured(id: SurfaceId, reason: string, mode: 'live'): LiveSurfaceReport
function notConfigured(id: SurfaceId, reason: string, mode: 'stored'): StoredSurfaceReport
function notConfigured(
  id: SurfaceId,
  reason: string,
  mode: 'live' | 'stored',
): LiveSurfaceReport | StoredSurfaceReport {
  const meta = SURFACES[id]
  return {
    id,
    label: meta.label,
    endpoint: meta.endpoint,
    mode,
    status: 'not-configured',
    reason,
  } as LiveSurfaceReport | StoredSurfaceReport
}

function liveFromPage(
  id: SurfaceId,
  target: string | null,
  raw: { path: string; params: ParamPairs; page: RawPage },
  durationMs: number,
  opts: { withFreshness: boolean; windowEndingAt: string; fetchBound?: FetchBoundInfo },
): LiveSurfaceReport {
  const meta = SURFACES[id]
  const request: WireShapeRequestInfo = {
    method: 'GET',
    path: raw.path,
    params: redactRequestParams(raw.params),
    note:
      'First page only — the pagination cursor is not followed. Parameter redaction is by key ' +
      'name and deliberately over-matches, so a <redacted> value is not necessarily a secret.',
  }
  if (!raw.page.ok) {
    return {
      id,
      label: meta.label,
      endpoint: meta.endpoint,
      mode: 'live',
      status: 'errored',
      target,
      request,
      error: errorInfo(raw.page),
      durationMs,
    }
  }
  const summary = summariseShape(raw.page.body, { itemsPath: meta.itemsPath })
  const drift = compareToBaseline(meta.baseline, summary)
  return {
    id,
    label: meta.label,
    endpoint: meta.endpoint,
    mode: 'live',
    status: 'ok',
    target,
    request,
    summary,
    drift,
    undeclared: undeclaredFrom(drift, meta.baseline),
    freshness: opts.withFreshness ? freshnessFrom(raw.page.body, opts.windowEndingAt) : null,
    fetchBound: opts.fetchBound ?? null,
    durationMs,
  }
}

function erroredLive(id: SurfaceId, target: string | null, error: ProviderErrorInfo, durationMs: number): LiveSurfaceReport {
  const meta = SURFACES[id]
  return {
    id,
    label: meta.label,
    endpoint: meta.endpoint,
    mode: 'live',
    status: 'errored',
    target,
    request: null,
    error,
    durationMs,
  }
}

async function probeAnthropicEnterprise(
  runDb: DbRunner,
  target: AnthropicOrgTarget,
  day: string,
  endpointBase: string,
): Promise<LiveSurfaceReport[]> {
  const ids: SurfaceId[] = ['anthropic-enterprise-user-usage', 'anthropic-enterprise-user-cost']
  const credential = await runDb((tx) =>
    resolveOrgCredential(tx, { provider: 'anthropic', externalOrgId: target.externalOrgId }),
  )
  if (!credential) {
    const reason = `Anthropic org ${target.externalOrgId} is registered as enterprise-analytics but no API key resolves for its credential_secret_name.`
    return ids.map((id) => notConfigured(id, reason, 'live'))
  }
  const startingAt = `${day}T00:00:00Z`
  const endingAt = oneBucketAfter(startingAt)
  // why(provider): mirror production's per-report request arrays; cost_type goes to the cost report only.
  const usageGroupBy = ['product', 'model']
  const costGroupBy = ['product', 'model', 'cost_type']
  const client = new AnthropicEnterpriseClient(endpointBase, credential.value)

  const out: LiveSurfaceReport[] = []
  for (const [id, report] of [
    ['anthropic-enterprise-user-usage', 'user_usage_report'],
    ['anthropic-enterprise-user-cost', 'user_cost_report'],
  ] as const) {
    const started = Date.now()
    try {
      const raw = await client.rawReportPage(report, {
        startingAt,
        endingAt,
        groupBy: report === 'user_cost_report' ? costGroupBy : usageGroupBy,
      })
      out.push(
        liveFromPage(id, target.externalOrgId, raw, Date.now() - started, {
          withFreshness: true,
          windowEndingAt: endingAt,
        }),
      )
    } catch (err) {
      out.push(erroredLive(id, target.externalOrgId, thrownInfo(err), Date.now() - started))
    }
  }
  return out
}

async function probeAnthropicAdmin(
  runDb: DbRunner,
  target: AnthropicOrgTarget,
  day: string,
  endpointBase: string,
): Promise<LiveSurfaceReport> {
  const id: SurfaceId = 'anthropic-admin-claude-code'
  const credential = await runDb((tx) =>
    resolveOrgCredential(tx, { provider: 'anthropic', externalOrgId: target.externalOrgId }),
  )
  if (!credential) {
    return notConfigured(
      id,
      `Anthropic org ${target.externalOrgId} is registered as claude-code-admin but no API key resolves for its credential_secret_name.`,
      'live',
    )
  }
  const client = new AnthropicAnalyticsClient(endpointBase, credential.value)
  const started = Date.now()
  try {
    const raw = await client.rawClaudeCodeUsagePage({ startingAt: day, limit: PROBE_PAGE_LIMIT })
    return liveFromPage(id, target.externalOrgId, raw, Date.now() - started, {
      withFreshness: false,
      windowEndingAt: day,
    })
  } catch (err) {
    return erroredLive(id, target.externalOrgId, thrownInfo(err), Date.now() - started)
  }
}

const GITHUB_PAT_SURFACE: SurfaceId = 'github-ai-credit-usage'
const GITHUB_APP_SURFACE: SurfaceId = 'github-user-daily-credits'

async function probeGithub(runDb: DbRunner, day: string): Promise<LiveSurfaceReport[]> {
  const both = (reason: string): LiveSurfaceReport[] => [
    notConfigured(GITHUB_PAT_SURFACE, reason, 'live'),
    notConfigured(GITHUB_APP_SURFACE, reason, 'live'),
  ]
  const slug = await runDb((tx) => findGithubEnterprise(tx))
  if (!slug) return both('No GitHub enterprise is registered in provider_enterprise.')

  let credential: Awaited<ReturnType<typeof resolveEnterpriseCredential>>
  try {
    credential = await runDb((tx) => resolveEnterpriseCredential(tx, { provider: 'github', externalId: slug }))
  } catch (err) {
    return both(err instanceof Error ? err.message : String(err))
  }
  if (!credential) {
    return both(`GitHub enterprise ${slug} has no credential wired for its credential_secret_name.`)
  }

  if (credential.kind === 'github-app') {
    return [
      notConfigured(
        GITHUB_PAT_SURFACE,
        `GitHub enterprise ${slug} is configured in App mode (provider_enterprise.github_app_id is set), so ai_credit/usage is not the read surface in use here — reconciliation reads the users-1-day metrics report instead. Nothing was called and nothing failed.`,
        'live',
      ),
      await probeGithubUserDailyCredits(slug, credential, day),
    ]
  }
  return [
    await probeGithubAiCredit(runDb, slug, credential.value, day),
    notConfigured(
      GITHUB_APP_SURFACE,
      `GitHub enterprise ${slug} is configured in PAT mode (provider_enterprise.github_app_id is not set), so the users-1-day metrics report is not the read surface in use here — reconciliation reads ai_credit/usage instead. Nothing was called and nothing failed.`,
      'live',
    ),
  ]
}

async function probeGithubAiCredit(
  runDb: DbRunner,
  slug: string,
  pat: string,
  day: string,
): Promise<LiveSurfaceReport> {
  const id = GITHUB_PAT_SURFACE
  const login = await runDb((tx) => findGithubProbeLogin(tx, slug))
  if (!login) {
    return notConfigured(
      id,
      `GitHub enterprise ${slug} has no mapped Copilot login in teammate_identity_map. ai_credit/usage is a per-user endpoint and rejects a query without one.`,
      'live',
    )
  }
  const [year, month, dayOfMonth] = day.split('-').map(Number) as [number, number, number]
  const started = Date.now()
  try {
    const client = GithubCopilotClient.withPat(slug, pat, PROBE_FETCH_OPTS)
    const raw = await client.rawAiCreditUsagePage(login, { year, month, day: dayOfMonth })
    return liveFromPage(id, slug, raw, Date.now() - started, { withFreshness: false, windowEndingAt: day })
  } catch (err) {
    return erroredLive(id, slug, thrownInfo(err), Date.now() - started)
  }
}

async function probeGithubUserDailyCredits(
  slug: string,
  credential: { value: string; appId?: string },
  day: string,
): Promise<LiveSurfaceReport> {
  const id = GITHUB_APP_SURFACE
  if (!credential.appId) {
    return notConfigured(
      id,
      `GitHub enterprise ${slug} resolved an App credential carrying no App id, so no installation token can be minted for the metrics report.`,
      'live',
    )
  }
  const started = Date.now()
  try {
    const client = GithubCopilotClient.withApp(
      slug,
      new GithubAppAuth(credential.appId, credential.value),
      PROBE_FETCH_OPTS,
    )
    const raw = await client.rawUserDailyCreditsPage(day, { lineLimit: PROBE_NDJSON_LINE_LIMIT })
    return liveFromTwoStep(id, slug, raw, day, Date.now() - started)
  } catch (err) {
    return erroredLive(id, slug, thrownInfo(err), Date.now() - started)
  }
}

function fetchBoundFrom(nd: RawUserDailyCreditsPage['ndjson']): FetchBoundInfo {
  return {
    linksAvailable: nd?.linksAvailable ?? 0,
    linksRead: nd?.linksRead ?? 0,
    lineLimit: nd?.lineLimit ?? PROBE_NDJSON_LINE_LIMIT,
    linesRead: nd?.linesRead ?? 0,
    linesCapped: nd?.linesCapped ?? false,
    linesUnparseable: nd?.linesUnparseable ?? 0,
    note:
      'A TWO-STEP read: one users-1-day report envelope, then ONE of the signed NDJSON files it ' +
      `links to, parsed to at most ${nd?.lineLimit ?? PROBE_NDJSON_LINE_LIMIT} lines. The record ` +
      'paths below therefore describe that sample, not the enterprise-day. ' +
      `\`${NDJSON_RECORDS_KEY}\` is the probe's own key for those lines — GitHub returns them as a ` +
      'separate file, not as part of the envelope. The download_links VALUES are signed URLs and ' +
      'are never returned by the probe; the report\'s key denylist withholds them as well.',
  }
}

export function liveFromTwoStep(
  id: SurfaceId,
  target: string,
  raw: RawUserDailyCreditsPage,
  day: string,
  durationMs: number,
): LiveSurfaceReport {
  const req = { path: raw.path, params: raw.params }
  const opts = { withFreshness: false, windowEndingAt: day }
  if (!raw.envelope.ok) {
    return liveFromPage(id, target, { ...req, page: raw.envelope }, durationMs, opts)
  }
  const nd = raw.ndjson
  if (nd?.error) {
    return liveFromPage(
      id,
      target,
      {
        ...req,
        page: {
          ...nd.error,
          bodyText: `The report envelope read OK; downloading its NDJSON file failed. ${nd.error.bodyText}`,
        },
      },
      durationMs,
      opts,
    )
  }
  const envelope = raw.envelope.body
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return liveFromPage(
      id,
      target,
      {
        ...req,
        page: {
          ok: false,
          status: raw.envelope.status,
          bodyText: `HTTP ${raw.envelope.status} but the report envelope is not a JSON object, so its download_links cannot be read. Observed JSON type: ${envelope === null ? 'null' : Array.isArray(envelope) ? 'array' : typeof envelope}.`,
          truncated: false,
        },
      },
      durationMs,
      opts,
    )
  }
  const root: Record<string, unknown> = { ...envelope, [NDJSON_RECORDS_KEY]: nd?.records ?? [] }
  return liveFromPage(id, target, { ...req, page: { ok: true, status: raw.envelope.status, body: root } }, durationMs, {
    ...opts,
    fetchBound: fetchBoundFrom(nd),
  })
}

export async function runLiveProbes(runDb: DbRunner, opts: { day: string }): Promise<LiveSurfaceReport[]> {
  const endpointBase = process.env.NUXT_ANTHROPIC_API_ENDPOINT
  const targets = await runDb((tx) => findAnthropicTargets(tx))
  const byKind = new Map(targets.map((t) => [t.apiKind, t]))
  const reports = new Map<SurfaceId, LiveSurfaceReport>()

  const enterprise = byKind.get('enterprise-analytics')
  if (!enterprise) {
    const reason =
      'No Anthropic org is registered with api_kind = enterprise-analytics. This is an expected state for an environment that reconciles Anthropic through the Admin API instead.'
    reports.set('anthropic-enterprise-user-usage', notConfigured('anthropic-enterprise-user-usage', reason, 'live'))
    reports.set('anthropic-enterprise-user-cost', notConfigured('anthropic-enterprise-user-cost', reason, 'live'))
  } else if (!endpointBase) {
    const reason = 'NUXT_ANTHROPIC_API_ENDPOINT is not set, so no Anthropic base URL is configured.'
    reports.set('anthropic-enterprise-user-usage', notConfigured('anthropic-enterprise-user-usage', reason, 'live'))
    reports.set('anthropic-enterprise-user-cost', notConfigured('anthropic-enterprise-user-cost', reason, 'live'))
  } else {
    for (const r of await probeAnthropicEnterprise(runDb, enterprise, opts.day, endpointBase)) reports.set(r.id, r)
  }

  const admin = byKind.get('claude-code-admin')
  if (!admin) {
    reports.set(
      'anthropic-admin-claude-code',
      notConfigured(
        'anthropic-admin-claude-code',
        'No Anthropic org is registered with api_kind = claude-code-admin. This is an expected state for an environment that reconciles Anthropic through Enterprise Analytics instead.',
        'live',
      ),
    )
  } else if (!endpointBase) {
    reports.set(
      'anthropic-admin-claude-code',
      notConfigured('anthropic-admin-claude-code', 'NUXT_ANTHROPIC_API_ENDPOINT is not set, so no Anthropic base URL is configured.', 'live'),
    )
  } else {
    reports.set('anthropic-admin-claude-code', await probeAnthropicAdmin(runDb, admin, opts.day, endpointBase))
  }

  for (const r of await probeGithub(runDb, opts.day)) reports.set(r.id, r)

  return SURFACE_ORDER.map((id) => reports.get(id)!).filter(Boolean)
}

export const STORED_DEFAULT_WINDOW_DAYS = 30
export const STORED_DEFAULT_ROW_LIMIT = 200
export const STORED_MAX_ROW_LIMIT = 2000

function asRows(value: unknown): unknown[] {
  if (value === null || value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

function storedOk(
  id: SurfaceId,
  rows: unknown[],
  scan: StoredScanInfo,
  durationMs: number,
): StoredSurfaceReport {
  const meta = SURFACES[id]
  const root = { [meta.itemsPath.replace(/\[\]$/, '')]: rows }
  const summary = summariseShape(root, { itemsPath: meta.itemsPath })
  const drift = compareToBaseline(meta.baseline, summary, { scopePrefix: meta.itemsPath })
  return {
    id,
    label: meta.label,
    endpoint: meta.endpoint,
    mode: 'stored',
    status: 'ok',
    scan,
    summary,
    drift,
    undeclared: undeclaredFrom(drift, meta.baseline),
    defaultedPaths: defaultedPathsIn(summary, meta.baseline),
    unobservable: unobservableIn(meta),
    durationMs,
  }
}

function storedErrored(id: SurfaceId, err: unknown): StoredSurfaceReport {
  const meta = SURFACES[id]
  return {
    id,
    label: meta.label,
    endpoint: meta.endpoint,
    mode: 'stored',
    status: 'errored',
    error: thrownInfo(err),
  }
}

export interface StoredScanOptions {
  windowDays: number
  rowLimit: number
}

export async function runStoredScans(runDb: DbRunner, opts: StoredScanOptions): Promise<StoredSurfaceReport[]> {
  const targets = await runDb((tx) => findAnthropicTargets(tx))
  const byKind = new Map(targets.map((t) => [t.apiKind, t]))
  const reports = new Map<SurfaceId, StoredSurfaceReport>()
  const { windowDays, rowLimit } = opts

  const enterprise = byKind.get('enterprise-analytics')
  if (!enterprise) {
    const reason = 'No Anthropic org is registered with api_kind = enterprise-analytics, so no Enterprise payloads are stored.'
    reports.set('anthropic-enterprise-user-usage', notConfigured('anthropic-enterprise-user-usage', reason, 'stored'))
    reports.set('anthropic-enterprise-user-cost', notConfigured('anthropic-enterprise-user-cost', reason, 'stored'))
  } else {
    const started = Date.now()
    try {
      const read = await runDb((tx) => readAnthropicPayloads(tx, 'enterprise-analytics', windowDays, rowLimit))
      const payloads = read.rows
      const scan: StoredScanInfo = {
        windowDays,
        rowLimit,
        rowsScanned: payloads.length,
        capped: read.capped,
        source: 'actual_spend.raw_payload',
        filter: 'source = anthropic-analytics-api:<the org whose api_kind is enterprise-analytics>',
      }
      const usageRows = payloads.flatMap((p) => asRows((p as { usage?: unknown })?.usage))
      const costRows = payloads.flatMap((p) => asRows((p as { cost?: unknown })?.cost))
      reports.set('anthropic-enterprise-user-usage', storedOk('anthropic-enterprise-user-usage', usageRows, scan, Date.now() - started))
      reports.set('anthropic-enterprise-user-cost', storedOk('anthropic-enterprise-user-cost', costRows, scan, Date.now() - started))
    } catch (err) {
      reports.set('anthropic-enterprise-user-usage', storedErrored('anthropic-enterprise-user-usage', err))
      reports.set('anthropic-enterprise-user-cost', storedErrored('anthropic-enterprise-user-cost', err))
    }
  }

  const admin = byKind.get('claude-code-admin')
  if (!admin) {
    reports.set(
      'anthropic-admin-claude-code',
      notConfigured('anthropic-admin-claude-code', 'No Anthropic org is registered with api_kind = claude-code-admin, so no Admin payloads are stored.', 'stored'),
    )
  } else {
    const started = Date.now()
    try {
      const read = await runDb((tx) => readAnthropicPayloads(tx, 'claude-code-admin', windowDays, rowLimit))
      const scan: StoredScanInfo = {
        windowDays,
        rowLimit,
        rowsScanned: read.rows.length,
        capped: read.capped,
        source: 'actual_spend.raw_payload',
        filter: 'source = anthropic-analytics-api:<the org whose api_kind is claude-code-admin>',
      }
      reports.set('anthropic-admin-claude-code', storedOk('anthropic-admin-claude-code', read.rows.flatMap(asRows), scan, Date.now() - started))
    } catch (err) {
      reports.set('anthropic-admin-claude-code', storedErrored('anthropic-admin-claude-code', err))
    }
  }

  const slug = await runDb((tx) => findGithubEnterprise(tx))
  if (!slug) {
    const reason = 'No GitHub enterprise is registered in provider_enterprise.'
    reports.set('github-ai-credit-usage', notConfigured('github-ai-credit-usage', reason, 'stored'))
    reports.set('github-user-daily-credits', notConfigured('github-user-daily-credits', reason, 'stored'))
  } else {
    const lane = `category IN (${GITHUB_COPILOT_CATEGORIES.join(', ')})`
    const github = [
      {
        id: 'github-ai-credit-usage' as const,
        read: readGithubUsageItems,
        filter: `enterprise_ref = the probed enterprise, ${lane}, raw->'items' is an array (the PAT-mode payload)`,
      },
      {
        id: 'github-user-daily-credits' as const,
        read: readGithubMetricsRecords,
        filter: `enterprise_ref = the probed enterprise, ${lane}, raw->'record' is an object (the App-mode payload)`,
      },
    ]
    for (const surface of github) {
      const started = Date.now()
      try {
        const counts = await runDb((tx) => readGithubRowCounts(tx, slug, windowDays))
        const read = await runDb((tx) => surface.read(tx, slug, windowDays, rowLimit))
        const scan: StoredScanInfo = {
          windowDays,
          rowLimit,
          rowsScanned: read.rows.length,
          capped: read.capped,
          source: 'reconciliation_record.raw',
          filter: surface.filter,
          unfiltered: { ...counts, note: UNFILTERED_NOTE },
        }
        reports.set(surface.id, storedOk(surface.id, read.rows.flatMap(asRows), scan, Date.now() - started))
      } catch (err) {
        reports.set(surface.id, storedErrored(surface.id, err))
      }
    }
  }

  return SURFACE_ORDER.map((id) => reports.get(id)!).filter(Boolean)
}

interface BoundedRead {
  rows: unknown[]
  capped: boolean
}

function bounded(all: unknown[], rowLimit: number): BoundedRead {
  return { rows: all.slice(0, rowLimit), capped: all.length > rowLimit }
}

async function readAnthropicPayloads(
  db: Db,
  apiKind: 'enterprise-analytics' | 'claude-code-admin',
  windowDays: number,
  rowLimit: number,
): Promise<BoundedRead> {
  const rows = await db.execute<{ payload: unknown }>(sql`
    SELECT a.raw_payload AS payload
      FROM actual_spend a
      JOIN provider_org po
        ON po.provider = 'anthropic'
       AND po.api_kind = ${apiKind}
       AND a.source = 'anthropic-analytics-api:' || po.external_org_id
     WHERE a.raw_payload IS NOT NULL
       AND a.date >= (CURRENT_DATE - make_interval(days => ${windowDays}))
     ORDER BY a.pulled_at DESC
     LIMIT ${rowLimit + 1}
  `)
  return bounded(rows.map((r) => r.payload), rowLimit)
}

const GITHUB_COPILOT_CATEGORIES = ['copilot_interactive', 'copilot_coding_agent'] as const

const githubLaneFilter = sql`r.category IN (${sql.join(GITHUB_COPILOT_CATEGORIES.map((c) => sql`${c}`), sql`, `)})`

// why(security): the enterprise_ref filter keeps another enterprise's payloads out of this report.
async function readGithubUsageItems(
  db: Db,
  enterpriseSlug: string,
  windowDays: number,
  rowLimit: number,
): Promise<BoundedRead> {
  const rows = await db.execute<{ items: unknown }>(sql`
    SELECT r.raw -> 'items' AS items
      FROM reconciliation_record r
     WHERE r.provider = 'github'
       AND r.enterprise_ref = ${enterpriseSlug}
       AND ${githubLaneFilter}
       AND jsonb_typeof(r.raw -> 'items') = 'array'
       AND r.period_date >= (CURRENT_DATE - make_interval(days => ${windowDays}))
     ORDER BY r.computed_at DESC
     LIMIT ${rowLimit + 1}
  `)
  return bounded(rows.map((r) => r.items), rowLimit)
}

async function readGithubMetricsRecords(
  db: Db,
  enterpriseSlug: string,
  windowDays: number,
  rowLimit: number,
): Promise<BoundedRead> {
  const rows = await db.execute<{ record: unknown }>(sql`
    SELECT r.raw -> 'record' AS record
      FROM reconciliation_record r
     WHERE r.provider = 'github'
       AND r.enterprise_ref = ${enterpriseSlug}
       AND ${githubLaneFilter}
       AND jsonb_typeof(r.raw -> 'record') = 'object'
       AND r.period_date >= (CURRENT_DATE - make_interval(days => ${windowDays}))
     ORDER BY r.computed_at DESC
     LIMIT ${rowLimit + 1}
  `)
  return bounded(rows.map((r) => r.record), rowLimit)
}

async function readGithubRowCounts(
  db: Db,
  enterpriseSlug: string,
  windowDays: number,
): Promise<{ rowsForProvider: number; rowsForEnterprise: number }> {
  const rows = await db.execute<{ provider_rows: string; enterprise_rows: string }>(sql`
    SELECT count(*)::text AS provider_rows,
           count(*) FILTER (WHERE r.enterprise_ref = ${enterpriseSlug})::text AS enterprise_rows
      FROM reconciliation_record r
     WHERE r.provider = 'github'
       AND r.period_date >= (CURRENT_DATE - make_interval(days => ${windowDays}))
  `)
  return {
    rowsForProvider: Number(rows[0]?.provider_rows ?? 0),
    rowsForEnterprise: Number(rows[0]?.enterprise_rows ?? 0),
  }
}

export interface RunWireShapeOptions {
  mode: 'live' | 'stored' | 'both'
  day: string
  storedWindowDays: number
  storedRowLimit: number
}

export async function runWireShapeProbe(runDb: DbRunner, opts: RunWireShapeOptions): Promise<WireShapeReport> {
  const live = opts.mode === 'stored' ? [] : await runLiveProbes(runDb, { day: opts.day })
  const stored =
    opts.mode === 'live'
      ? []
      : await runStoredScans(runDb, { windowDays: opts.storedWindowDays, rowLimit: opts.storedRowLimit })
  return {
    generatedAt: new Date().toISOString(),
    day: opts.day,
    mode: opts.mode,
    note: REPORT_NOTE,
    live,
    stored,
  }
}
