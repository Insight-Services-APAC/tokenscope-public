import { z } from 'zod'
import { resilientFetch } from '../utils/resilient-fetch'
import { classifyProbeError } from '../utils/redact-probe-error'
import { canonicaliseEmail } from '../../shared/identity/email'
import { ACTIVITY_LABEL_MAX, NO_CONTROL_CHARS_RE as DISPLAY_TEXT_RE } from '../../shared/schemas/display-text'
import { CODEX_THREAD_QUERY_SOURCE, CodexCostSourceSchema } from '../../shared/usage/openai-surface'
import { CODEX_LATE_ARRIVAL_HOURS, codexPreviousObservation } from '../usage/codex-thread-interval'

// why(security): instance ids are interpolated into KQL string literals; hex and dashes only, so no quote or backslash can break out.
const SESSION_ID_RE = /^[0-9a-f-]{36}$/i

const DEFAULT_LOOKBACK_DAYS = 7
const MAX_LOOKBACK_DAYS = 90

const HEALTHCHECK_TIMEOUT_MS = 10_000

export function isoDuration(days: number, durations: { oneDay: string; sevenDays: string }): string {
  if (days === 1) return durations.oneDay
  if (days === 7) return durations.sevenDays
  return `P${days}D`
}

export function resolveLookbackDays(raw: number | undefined): number {
  if (raw === Number.POSITIVE_INFINITY) return MAX_LOOKBACK_DAYS
  if (!Number.isFinite(raw as number)) return DEFAULT_LOOKBACK_DAYS
  const days = Math.floor(raw as number)
  if (days < 1) return DEFAULT_LOOKBACK_DAYS
  return Math.min(days, MAX_LOOKBACK_DAYS)
}

function assertSafeSessionId(sessionId: string): void {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error('getSessionUsage: session id must be a 36-char UUID-shaped string')
  }
}

const UsageRecordSchema = z.object({
  tokens: z.number().int().nonnegative(),
  tokenType: z.string(),
  model: z.string(),
  tsEvent: z.string(),
  sourceRunId: z.string().optional(),
  organizationId: z.string().optional(),
  emittingOrgId: z.string().optional(),
  openaiWorkspaceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  codexUsdMicros: z.number().int().nonnegative().max(99_999_999_999_999).optional(),
  codexCostSource: CodexCostSourceSchema.optional(),
  codexPricingHeld: z.literal(true).optional(),
  codexPreviousObservedAt: z.string().optional(),
  codexCreditMicros: z.number().int().nonnegative().optional(),
  codexAccountClass: z.literal('personal').optional(),
  codexIngestedAt: z.string().optional(),
  projectCodeHash: z.string().optional(),
  repoFingerprint: z.string().optional(),
  launchCodeHash: z.string().optional(),
  activity: z.string().optional(),
  claudeSessionId: z.string().optional(),
  // why(security): a backfilled record is advisory and never reconciled; dedup is not authenticity.
  backfill: z.boolean().optional(),
  imported: z.boolean().optional(),
  nanoAiu: z.number().optional(),
  cacheWrite1hTokens: z.number().int().nonnegative().optional(),
  // why(provider): Claude's query_source is its own token (repl_main_thread, agent:custom), not 'main'; classify with shared/usage/query-source.ts, never by equality.
  querySource: z.string().optional(),
  lawCostUsd: z.number().optional(),
  // why(security): the emitting email is never an attribution key; money binds to the instance.
  emittingEmail: z.string().optional(),
})
export type UsageRecord = z.infer<typeof UsageRecordSchema>

const SessionUsage = z.object({
  session_id: z.string(),
  usage: z.array(UsageRecordSchema),
})

export interface SignalRecord {
  signalName: string
  value: number
  tsEvent: string
  sourceRunId?: string
}

export const SIGNAL_WIRE_COLUMNS = {
  tool_count: 'sig.tool_count',
  mcp_count: 'sig.mcp_count',
  ctx_pct: 'sig.ctx_pct',
  turn_count: 'sig.turn_count',
} as const

const SIGNAL_KQL_PROJECTION = ['_ts', '_req', ...Object.keys(SIGNAL_WIRE_COLUMNS)] as const

const SessionSummaryListSchema = z.object({
  sessions: z.array(
    z.object({
      sessionId: z.string(),
      instanceId: z.string().optional(),
      email: z.string(),
      firstEvent: z.string(),
      lastEvent: z.string(),
      tokens: z.number(),
      costUsd: z.number(),
      models: z.array(z.string()),
    }),
  ),
})

export interface SessionSummary {
  sessionId: string
  instanceId?: string
  email: string
  firstEvent: string
  lastEvent: string
  tokens: number
  costUsd: number
  models: string[]
}

// why(perf): each read starts at the watermark minus WATERMARK_LOOKBACK_MS; the overlap tolerates out-of-order ingestion and onConflictDoNothing dedups it.
export const WATERMARK_LOOKBACK_MS = 5 * 60 * 1000

export interface ReaderHealth {
  ok: boolean
  kind: 'log-analytics' | 'local'
  latencyMs: number
  error?: string
  correlationId?: string
}

// why(provider): trailing 24 h, not since the cap reset; the daily cap resets at a workspace-specific hour, so this can warn early but never late.
export const BILLABLE_INGESTION_LAST_24H_KQL =
  'Usage | where TimeGenerated > ago(24h) | where IsBillable == true | summarize sum(Quantity)'

export interface IngestionLast24h {
  megabytes: number | null
  kind: 'log-analytics' | 'local'
  latencyMs: number
  error?: string
  correlationId?: string
}

export interface InstancePresence {
  records: number
  usageRecords: number
  firstSeen: string | null
  lastSeen: string | null
}

export interface EventWindow {
  from: Date
  to: Date
}

export function eventWindowClause(window?: EventWindow): string {
  if (!window) return ''
  return `| where TimeGenerated >= datetime(${window.from.toISOString()}) and TimeGenerated < datetime(${window.to.toISOString()})`
}

function queryTimespan(
  lookbackDays: number,
  durations: typeof import('@azure/monitor-query').Durations,
  window?: EventWindow,
): { duration: string } | { startTime: Date; endTime: Date } {
  if (window) return { startTime: window.from, endTime: window.to }
  return { duration: isoDuration(lookbackDays, durations) }
}

export const WINDOWED_QUERY_TIMEOUT_S = 30

export const JOINER_QUERY_TIMEOUT_S = 40
export const JOINER_QUERY_ABORT_MS = 45_000

function queryOptions(window?: EventWindow): { serverTimeoutInSeconds: number; abortSignal: AbortSignal } {
  return {
    serverTimeoutInSeconds: window ? WINDOWED_QUERY_TIMEOUT_S : JOINER_QUERY_TIMEOUT_S,
    abortSignal: AbortSignal.timeout(JOINER_QUERY_ABORT_MS),
  }
}

export function inEventWindow(tsEvent: string, window?: EventWindow): boolean {
  if (!window) return true
  const t = new Date(tsEvent).getTime()
  return t >= window.from.getTime() && t < window.to.getTime()
}

export interface StoredUsageArrival {
  records: number
  settledUsageRecords: number
  newestSettledUsageAt: string | null
}

export interface TelemetryReader {
  getSessionUsage(
    sessionId: string,
    sinceTsEvent?: Date,
    counters?: ParseCounters,
    window?: EventWindow,
    lateArrivals?: boolean,
  ): Promise<UsageRecord[]>
  getSignalUsage?(
    sessionId: string,
    sinceTsEvent?: Date,
    counters?: ParseCounters,
    window?: EventWindow,
  ): Promise<SignalRecord[]>
  listSessions(emails: string[], opts?: { lookbackDays?: number; limit?: number }): Promise<SessionSummary[]>
  instancePresence?(instanceId: string, hours: number): Promise<InstancePresence>
  usageArrival?(opts: {
    windowMinutes: number
    settleMinutes: number
    storedWindowMinutes: number
    timeoutMs: number
  }): Promise<StoredUsageArrival>
  // why(provider): the probe reads the real OTelLogs table (not print) so it fails exactly when the joiner would.
  healthCheck(opts?: { timeoutMs?: number }): Promise<ReaderHealth>
  billableIngestionLast24h(opts?: { timeoutMs?: number }): Promise<IngestionLast24h>
  readonly appliedLookbackDays?: number
}

export class LocalCollectorReader implements TelemetryReader {
  constructor(private readonly endpoint: string) {}

  async healthCheck(opts: { timeoutMs?: number } = {}): Promise<ReaderHealth> {
    const start = Date.now()
    try {
      const res = await resilientFetch(
        `${this.endpoint}/v1/health`,
        {},
        opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs, retries: 0 } : {},
      )
      return { ok: res.ok, kind: 'local', latencyMs: Date.now() - start, error: res.ok ? undefined : `HTTP ${res.status}` }
    } catch (err) {
      // why(security): this path resolves with the raw error, so the caller's redaction never runs; redact here, a network error can carry host and port.
      const { reason, correlationId } = classifyProbeError(err, 'telemetry-reader:local-collector')
      return { ok: false, kind: 'local', latencyMs: Date.now() - start, error: reason, correlationId }
    }
  }

  async billableIngestionLast24h(): Promise<IngestionLast24h> {
    return { megabytes: null, kind: 'local', latencyMs: 0, error: 'unsupported' }
  }

  async getSessionUsage(
    sessionId: string,
    sinceTsEvent?: Date,
    _counters?: ParseCounters,
    window?: EventWindow,
    lateArrivals = false,
  ): Promise<UsageRecord[]> {
    assertSafeSessionId(sessionId)
    const res = await resilientFetch(
      `${this.endpoint}/v1/sessions/${encodeURIComponent(sessionId)}/usage`,
    )
    if (!res.ok) {
      throw new Error(`telemetry store GET usage HTTP ${res.status}`)
    }
    const usage = SessionUsage.parse(await res.json()).usage.filter((u) => inEventWindow(u.tsEvent, window))
    if (!sinceTsEvent) return usage
    const cutoff = sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS
    const recentArrival = Date.now() - CODEX_LATE_ARRIVAL_HOURS * 3_600_000
    return usage.filter((u) =>
      Date.parse(u.tsEvent) > cutoff ||
      (lateArrivals && (u.backfill === true || (u.querySource === CODEX_THREAD_QUERY_SOURCE &&
        Date.parse(u.codexIngestedAt ?? '') > recentArrival))),
    )
  }

  async getSignalUsage(_sessionId: string, _sinceTsEvent?: Date): Promise<SignalRecord[]> {
    return []
  }

  async instancePresence(instanceId: string, hours: number): Promise<InstancePresence> {
    assertSafeSessionId(instanceId)
    const usage = await this.getSessionUsage(instanceId)
    const cutoff = Date.now() - Math.max(Math.floor(hours), 1) * 3600_000
    const inWindow = usage.filter((u) => {
      const t = new Date(u.tsEvent).getTime()
      return Number.isFinite(t) && t >= cutoff
    })
    const times = inWindow.map((u) => new Date(u.tsEvent).getTime()).sort((a, b) => a - b)
    return {
      records: inWindow.length,
      usageRecords: inWindow.length,
      firstSeen: times.length ? new Date(times[0]!).toISOString() : null,
      lastSeen: times.length ? new Date(times[times.length - 1]!).toISOString() : null,
    }
  }

  async listSessions(
    emails: string[],
    opts: { lookbackDays?: number; limit?: number } = {},
  ): Promise<SessionSummary[]> {
    if (emails.length === 0) return []
    const params = new URLSearchParams()
    for (const e of emails) params.append('email', e)
    if (opts.lookbackDays) params.set('lookbackDays', String(opts.lookbackDays))
    if (opts.limit) params.set('limit', String(opts.limit))
    const res = await resilientFetch(`${this.endpoint}/v1/sessions?${params.toString()}`)
    if (!res.ok) throw new Error(`telemetry store GET sessions HTTP ${res.status}`)
    return SessionSummaryListSchema.parse(await res.json()).sessions
  }
}

export const KQL_PROJECTED_COLUMNS = {
  TokenscopeSessionId: '_sid',
  Model: '_model',
  TokenType: 'TokenType',
  Tokens: 'tolong(Tokens)',
  TsEvent: '_ts',
  SourceRunId: '_req',
  OrganizationId: '_org',
  ProjectCodeHash: '_proj',
  RepoFingerprint: '_repofp',
  LaunchCodeHash: '_launch',
  Activity: '_act',
  ClaudeSessionId: '_csid',
  Backfill: '_backfill',
  NanoAiu: '_nano_aiu',
  CacheWrite1h: '_cwrite1h',
  QuerySource: '_qsrc',
  LawCostUsd: '_law_cost',
  UserEmail: '_uemail',
  OpenAiWorkspaceHash: '_openai_workspace',
  CodexUsdMicros: '_codex_usd',
  CodexCostSource: '_codex_cost_source',
  CodexPreviousObservedAt: '_codex_previous',
  CodexCreditMicros: '_codex_credit',
  CodexAccountClass: '_codex_account',
} as const

const KQL_PROJECTION = Object.keys(KQL_PROJECTED_COLUMNS)

function kqlFinalProjectClause(): string {
  return Object.entries(KQL_PROJECTED_COLUMNS)
    .map(([name, expr]) => (name === expr ? name : `${name} = ${expr}`))
    .join(', ')
}

export function buildSessionUsageKql(
  sessionId: string,
  sinceTsEvent?: Date,
  window?: EventWindow,
  lateArrivals = false,
): string {
  // why(security): self-guard the interpolated id; the builder is exported, so a future caller must not reopen the KQL injection hole.
  assertSafeSessionId(sessionId)
  const lateClause = lateArrivals
    ? ` or ((tostring(Attributes['query_source']) == '${CODEX_THREAD_QUERY_SOURCE}' or tostring(ResourceAttributes['tokenscope.backfill']) == 'true') and ingestion_time() > ago(${CODEX_LATE_ARRIVAL_HOURS}h))`
    : ''
  const sinceClause = sinceTsEvent
    ? `| where TimeGenerated > datetime(${new Date(
        sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS,
      ).toISOString()})${lateClause}`
    : ''
  return `
    OTelLogs
    | where ${API_REQUEST_ROW_KQL}
    | where tostring(ResourceAttributes['tokenscope.instance_id']) == '${sessionId}'
    ${sinceClause}
    ${eventWindowClause(window)}
    | extend _model = tostring(Attributes['model']),
             _req = tostring(Attributes['request_id']),
             _org = tostring(Attributes['organization.id']),
             _proj = tostring(ResourceAttributes['project.code_hash']),
             _repofp = tostring(ResourceAttributes['repo.fingerprint']),
             _launch = tostring(ResourceAttributes['tokenscope.launch_code_hash']),
             _act = tostring(ResourceAttributes['tokenscope.activity']),
             _csid = tostring(Attributes['session.id']),
             _backfill = tostring(ResourceAttributes['tokenscope.backfill']),
             _nano_aiu = todouble(Attributes['github.copilot.nano_aiu']),
             _cwrite1h = tolong(Attributes['cache_creation_1h_tokens']),
             _qsrc = tostring(Attributes['query_source']),
             _law_cost = todouble(Attributes['cost_usd']),
             // mig 0119 — the EMITTING ACCOUNT. Absent/toggled-off emission
             // yields '' here, which the parser reads as "no address" and the
             // joiner stamps billing_lane='unknown' (== today's behaviour).
             _uemail = tostring(Attributes['user.email']),
             _openai_workspace = tostring(Attributes['tokenscope.openai_workspace_hash']),
             _codex_usd = tostring(Attributes['tokenscope.codex.usd_micros']),
             _codex_cost_source = tostring(Attributes['tokenscope.codex.cost_source']),
             _codex_previous = tostring(Attributes['tokenscope.codex.previous_observed_at']),
             _codex_credit = tostring(Attributes['tokenscope.codex.credit_micros']),
             _codex_account = tostring(Attributes['tokenscope.codex.account_class']),
             _ts = TimeGenerated
    | project _sid = tostring(ResourceAttributes['tokenscope.instance_id']), _model, _req, _org, _proj, _repofp, _launch, _act, _csid, _backfill, _ts, _nano_aiu, _cwrite1h, _qsrc, _law_cost, _uemail, _openai_workspace,
              _codex_usd, _codex_cost_source, _codex_previous, _codex_credit, _codex_account,
              _input = tolong(Attributes['input_tokens']),
              _output = tolong(Attributes['output_tokens']),
              _cread = tolong(Attributes['cache_read_tokens']),
              _ccreate = tolong(Attributes['cache_creation_tokens'])
    | mv-expand TokenType = dynamic(['input','output','cache-read','cache-write']) to typeof(string),
                Tokens = pack_array(_input, _output, _cread, _ccreate) to typeof(long)
    | where Tokens > 0 or (_qsrc == '${CODEX_THREAD_QUERY_SOURCE}' and TokenType == 'output'
        and coalesce(_input, 0) == 0 and coalesce(_output, 0) == 0
        and coalesce(_cread, 0) == 0 and coalesce(_ccreate, 0) == 0
        and (isnotempty(_codex_usd) or isnotempty(_codex_credit)))
    | extend Tokens = coalesce(Tokens, 0)
    | project ${kqlFinalProjectClause()}
  `.trim()
}

// why(provider): reasoning.output_tokens is a subset of output_tokens; emitting it as its own row would double-count.
export const GENAI_TOKEN_UNIT_MAP: ReadonlyArray<{ unit: string; attr: string }> = [
  { unit: 'input', attr: 'gen_ai.usage.input_tokens' },
  { unit: 'output', attr: 'gen_ai.usage.output_tokens' },
  { unit: 'cache-read', attr: 'gen_ai.usage.cache_read.input_tokens' },
  { unit: 'cache-write', attr: 'gen_ai.usage.cache_creation.input_tokens' },
]

const GENAI_LAW_TABLE = 'OTelLogs'
const GENAI_OPERATION = 'chat'

export function copilotNativeOtelEnabled(): boolean {
  return process.env.NUXT_COPILOT_NATIVE_OTEL === 'true'
}

export function buildSessionUsageKqlGenAI(sessionId: string, sinceTsEvent?: Date, window?: EventWindow): string {
  // why(security): self-guard the interpolated id; the builder is exported, so a future caller must not reopen the KQL injection hole.
  assertSafeSessionId(sessionId)
  const sinceClause = sinceTsEvent
    ? `| where TimeGenerated > datetime(${new Date(
        sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS,
      ).toISOString()})`
    : ''
  const tokenTypes = GENAI_TOKEN_UNIT_MAP.map((m) => `'${m.unit}'`).join(',')
  const tokenExtracts = GENAI_TOKEN_UNIT_MAP.map((m, i) => `_t${i} = tolong(Attributes['${m.attr}'])`).join(',\n             ')
  const tokenArray = GENAI_TOKEN_UNIT_MAP.map((_, i) => `_t${i}`).join(', ')
  return `
    ${GENAI_LAW_TABLE}
    | where tostring(Attributes['gen_ai.operation.name']) == '${GENAI_OPERATION}'
    | where tostring(ResourceAttributes['tokenscope.instance_id']) == '${sessionId}'
    ${sinceClause}
    ${eventWindowClause(window)}
    | extend _model = coalesce(tostring(Attributes['gen_ai.response.model']), tostring(Attributes['gen_ai.request.model'])),
             _req = tostring(Attributes['gen_ai.response.id']),
             _org = '',
             _proj = tostring(ResourceAttributes['project.code_hash']),
             _repofp = tostring(ResourceAttributes['repo.fingerprint']),
             _launch = tostring(ResourceAttributes['tokenscope.launch_code_hash']),
             _act = tostring(ResourceAttributes['tokenscope.activity']),
             _csid = tostring(Attributes['gen_ai.conversation.id']),
             _backfill = '',
             _nano_aiu = todouble(''),
             _cwrite1h = tolong(''),
             _qsrc = '',
             _law_cost = todouble(''),
             _uemail = '',
             _openai_workspace = '',
             _ts = TimeGenerated,
             ${tokenExtracts}
    | project _sid = tostring(ResourceAttributes['tokenscope.instance_id']), _model, _req, _org, _proj, _repofp, _launch, _act, _csid, _backfill, _ts, _nano_aiu, _cwrite1h, _qsrc, _law_cost, _uemail, _openai_workspace,
              _codex_usd = '', _codex_cost_source = '', _codex_previous = '', _codex_credit = '', _codex_account = '', ${tokenArray}
    | mv-expand TokenType = dynamic([${tokenTypes}]) to typeof(string),
                Tokens = pack_array(${tokenArray}) to typeof(long)
    | where Tokens > 0
    | project ${kqlFinalProjectClause()}
  `.trim()
}

// why(security): emitter-controlled strings are length-bounded before they reach an indexed text column; reject, never truncate.
export const MAX_CLAUDE_SESSION_ID_LENGTH = 128
export const MAX_SOURCE_RUN_ID_LENGTH = 128
export const MAX_MODEL_LENGTH = 256
export const MAX_PROJECT_CODE_HASH_LENGTH = 128
export const MAX_EMITTING_EMAIL_LENGTH = 320
export const MAX_ORGANIZATION_ID_LENGTH = 128
export const MAX_QUERY_SOURCE_LENGTH = 256
// why(security): a device's own numbers; past these a value is not usage, and one stored would overflow a day's total and stop everybody's rollup. The same limits as an imported record (server/usage/instance-import.ts).
export const MAX_TOKENS_PER_LINE = 1e12
export const MAX_COST_USD_PER_LINE = 1e6
export const MAX_NANO_AIU_PER_LINE = 1e15

const MAX_ACTIVITY_RAW_LENGTH = ACTIVITY_LABEL_MAX * 12

export function boundActivityLabel(raw: string): string | null {
  if (raw.length > MAX_ACTIVITY_RAW_LENGTH) return null
  let decoded = raw
  if (/%[0-9A-Fa-f]{2}/.test(raw)) {
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      return null
    }
  }
  const label = decoded.trim()
  if ([...label].length > ACTIVITY_LABEL_MAX) return null
  if (!DISPLAY_TEXT_RE.test(label)) return null
  return label
}

export const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

export const NO_CONTROL_CHARS_RE = /^[\P{Cc}\x80-\x9F]*$/u

function boundIdentifier(raw: string, maxLen: number, charset: RegExp): string | null {
  if (raw.length > maxLen) return null
  if (!charset.test(raw)) return null
  return raw
}

export interface ParseCounters {
  skippedNoTimestamp: number
  rejectedClaudeSessionId: number
  rejectedModel: number
  rejectedProjectCodeHash: number
  rejectedActivity: number
  rejectedSourceRunId: number
  rejectedEmittingEmail: number
  rejectedOrganizationId: number
  rejectedQuerySource: number
  rejectedAmount: number
}

export function emptyParseCounters(): ParseCounters {
  return {
    skippedNoTimestamp: 0,
    rejectedClaudeSessionId: 0,
    rejectedModel: 0,
    rejectedProjectCodeHash: 0,
    rejectedActivity: 0,
    rejectedSourceRunId: 0,
    rejectedEmittingEmail: 0,
    rejectedOrganizationId: 0,
    rejectedQuerySource: 0,
    rejectedAmount: 0,
  }
}

export function mergeParseCounters(target: ParseCounters, source: ParseCounters): void {
  target.skippedNoTimestamp += source.skippedNoTimestamp
  target.rejectedClaudeSessionId += source.rejectedClaudeSessionId
  target.rejectedModel += source.rejectedModel
  target.rejectedProjectCodeHash += source.rejectedProjectCodeHash
  target.rejectedActivity += source.rejectedActivity
  target.rejectedSourceRunId += source.rejectedSourceRunId
  target.rejectedEmittingEmail += source.rejectedEmittingEmail
  target.rejectedOrganizationId += source.rejectedOrganizationId
  target.rejectedQuerySource += source.rejectedQuerySource
  target.rejectedAmount += source.rejectedAmount
}

export function parseLogAnalyticsRows(
  columnNames: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  counters?: ParseCounters,
): UsageRecord[] {
  const idx = (name: string) => columnNames.indexOf(name)
  const iType = idx('TokenType')
  const iTokens = idx('Tokens')
  const iModel = idx('Model')
  const iTs = idx('TsEvent')
  const iRun = idx('SourceRunId')
  const iOrg = idx('OrganizationId')
  const iOpenAiWorkspaceHash = idx('OpenAiWorkspaceHash')
  const iProj = idx('ProjectCodeHash')
  const iRepoFp = idx('RepoFingerprint')
  const iLaunch = idx('LaunchCodeHash')
  const iAct = idx('Activity')
  const iCsid = idx('ClaudeSessionId')
  const iBackfill = idx('Backfill')
  const iNanoAiu = idx('NanoAiu')
  const iCacheWrite1h = idx('CacheWrite1h')
  const iQuerySource = idx('QuerySource')
  const iCodexUsd = idx('CodexUsdMicros')
  const iCodexCostSource = idx('CodexCostSource')
  const iCodexPrevious = idx('CodexPreviousObservedAt')
  const iCodexCredit = idx('CodexCreditMicros')
  const iCodexAccount = idx('CodexAccountClass')
  const iLawCost = idx('LawCostUsd')
  const iUserEmail = idx('UserEmail')
  const out: UsageRecord[] = []
  for (const row of rows) {
    const tokenType = iType >= 0 ? String(row[iType] ?? '') : ''
    const tokens = iTokens >= 0 ? Number(row[iTokens] ?? 0) : 0
    const isThread = row[iQuerySource] === CODEX_THREAD_QUERY_SOURCE
    if (!tokenType || !Number.isFinite(tokens) || tokens < 0 || (!isThread && tokens === 0)) continue
    if (tokens > MAX_TOKENS_PER_LINE) {
      if (counters) counters.rejectedAmount += 1
      continue
    }
    const tsRaw = iTs >= 0 ? row[iTs] : null
    let tsEvent: string
    if (tsRaw instanceof Date && Number.isFinite(tsRaw.getTime())) {
      tsEvent = tsRaw.toISOString()
    } else if (tsRaw != null && String(tsRaw) && Number.isFinite(new Date(String(tsRaw)).getTime())) {
      tsEvent = String(tsRaw)
    } else {
      if (counters) counters.skippedNoTimestamp += 1
      continue
    }
    const modelRaw = iModel >= 0 ? String(row[iModel] ?? 'unknown') : 'unknown'
    const model = boundIdentifier(modelRaw, MAX_MODEL_LENGTH, NO_CONTROL_CHARS_RE)
    if (model === null) {
      if (counters) counters.rejectedModel += 1
      continue
    }
    const rec: UsageRecord = {
      tokens: Math.trunc(tokens),
      tokenType,
      model,
      tsEvent,
    }
    const run = iRun >= 0 ? row[iRun] : null
    if (run != null && String(run)) {
      const bounded = boundIdentifier(String(run), MAX_SOURCE_RUN_ID_LENGTH, SAFE_IDENTIFIER_RE)
      if (bounded !== null) rec.sourceRunId = bounded
      else if (counters) counters.rejectedSourceRunId += 1
    }
    // why(provider): organizationId stays unbounded because it picks the reconciliation lane; bounding it would silently move a record's lane.
    const org = iOrg >= 0 ? row[iOrg] : null
    const openAiWorkspaceHash = iOpenAiWorkspaceHash >= 0 ? row[iOpenAiWorkspaceHash] : null
    if (typeof openAiWorkspaceHash === 'string' && /^[a-f0-9]{64}$/.test(openAiWorkspaceHash))
      rec.openaiWorkspaceHash = openAiWorkspaceHash
    if (org != null && String(org)) {
      rec.organizationId = String(org)
      const bounded = boundIdentifier(String(org), MAX_ORGANIZATION_ID_LENGTH, NO_CONTROL_CHARS_RE)
      if (bounded !== null) rec.emittingOrgId = bounded
      else if (counters) counters.rejectedOrganizationId += 1
    }
    const proj = iProj >= 0 ? row[iProj] : null
    if (proj != null && String(proj)) {
      const bounded = boundIdentifier(String(proj), MAX_PROJECT_CODE_HASH_LENGTH, NO_CONTROL_CHARS_RE)
      if (bounded !== null) rec.projectCodeHash = bounded
      else if (counters) counters.rejectedProjectCodeHash += 1
    }
    // why(security): a fingerprint is only ever compared for equality, so anything that is not 64 lower-case hex is dropped, not stored.
    const repoFp = iRepoFp >= 0 ? row[iRepoFp] : null
    if (repoFp != null && /^[0-9a-f]{64}$/.test(String(repoFp))) rec.repoFingerprint = String(repoFp)
    const launch = iLaunch >= 0 ? row[iLaunch] : null
    if (launch != null && String(launch)) {
      const bounded = boundIdentifier(String(launch), MAX_PROJECT_CODE_HASH_LENGTH, NO_CONTROL_CHARS_RE)
      if (bounded !== null) rec.launchCodeHash = bounded
    }
    const act = iAct >= 0 ? row[iAct] : null
    if (act != null && String(act)) {
      const label = boundActivityLabel(String(act))
      if (label === null) {
        if (counters) counters.rejectedActivity += 1
      } else if (label) {
        rec.activity = label
      }
    }
    const csid = iCsid >= 0 ? row[iCsid] : null
    if (csid != null && String(csid)) {
      const bounded = boundIdentifier(String(csid), MAX_CLAUDE_SESSION_ID_LENGTH, SAFE_IDENTIFIER_RE)
      if (bounded !== null) rec.claudeSessionId = bounded
      else if (counters) counters.rejectedClaudeSessionId += 1
    }
    const backfill = iBackfill >= 0 ? row[iBackfill] : null
    if (backfill != null && String(backfill).toLowerCase() === 'true') rec.backfill = true
    const oneHour = tokenType === 'cache-write' && iCacheWrite1h >= 0 ? Number(row[iCacheWrite1h] ?? 0) : 0
    if (Number.isFinite(oneHour) && oneHour > 0) rec.cacheWrite1hTokens = Math.min(Math.trunc(oneHour), rec.tokens)
    const nanoAiu = iNanoAiu >= 0 ? row[iNanoAiu] : null
    if (nanoAiu != null && nanoAiu !== '' && Number.isFinite(Number(nanoAiu))) {
      if (Number(nanoAiu) <= MAX_NANO_AIU_PER_LINE) rec.nanoAiu = Number(nanoAiu)
      else if (counters) counters.rejectedAmount += 1
    }
    const qsrc = iQuerySource >= 0 ? row[iQuerySource] : null
    if (qsrc != null && String(qsrc)) {
      const bounded = boundIdentifier(String(qsrc), MAX_QUERY_SOURCE_LENGTH, NO_CONTROL_CHARS_RE)
      if (bounded !== null) rec.querySource = bounded
      else if (counters) counters.rejectedQuerySource += 1
    }
    if (isThread) {
      if (!rec.claudeSessionId || !rec.sourceRunId || !Number.isSafeInteger(tokens)) continue
      const previous = codexPreviousObservation(row[iCodexPrevious], tsEvent)
      if (previous) {
        rec.codexPreviousObservedAt = previous
        const usd = codexWireMicros(row[iCodexUsd], 99_999_999_999_999)
        const source = CodexCostSourceSchema.safeParse(row[iCodexCostSource])
        if (usd !== undefined && source.success) {
          rec.codexUsdMicros = usd
          rec.codexCostSource = source.data
        }
        if (usd === undefined && row[iCodexCostSource] === 'overlap-held') rec.codexPricingHeld = true
        const credit = codexWireMicros(row[iCodexCredit], Number.MAX_SAFE_INTEGER)
        if (credit !== undefined) rec.codexCreditMicros = credit
      }
      if (row[iCodexAccount] === 'personal' && !rec.openaiWorkspaceHash) rec.codexAccountClass = 'personal'
      if (tokens === 0 && (tokenType !== 'output' || (rec.codexUsdMicros === undefined && rec.codexCreditMicros === undefined))) continue
    }
    const lawCost = iLawCost >= 0 ? row[iLawCost] : null
    if (lawCost != null && lawCost !== '' && Number.isFinite(Number(lawCost))) {
      if (Math.abs(Number(lawCost)) <= MAX_COST_USD_PER_LINE) rec.lawCostUsd = Number(lawCost)
      else if (counters) counters.rejectedAmount += 1
    }
    const uemail = iUserEmail >= 0 ? row[iUserEmail] : null
    if (uemail != null && String(uemail)) {
      const bounded = boundIdentifier(String(uemail), MAX_EMITTING_EMAIL_LENGTH, NO_CONTROL_CHARS_RE)
      if (bounded === null) {
        if (counters) counters.rejectedEmittingEmail += 1
      } else {
        const canon = canonicaliseEmail(bounded)
        if (canon) rec.emittingEmail = canon
      }
    }
    out.push(rec)
  }
  return out
}

function codexWireMicros(value: unknown, limit: number): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,16}$/.test(value))) return
  const micros = Number(value)
  if (Number.isSafeInteger(micros) && micros >= 0 && micros <= limit) return micros
}

export function buildSignalUsageKql(sessionId: string, sinceTsEvent?: Date, window?: EventWindow): string {
  // why(security): self-guard the interpolated id; the builder is exported, so a future caller must not reopen the KQL injection hole.
  assertSafeSessionId(sessionId)
  const sinceClause = sinceTsEvent
    ? `| where TimeGenerated > datetime(${new Date(
        sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS,
      ).toISOString()})`
    : ''
  const sigProject = Object.entries(SIGNAL_WIRE_COLUMNS)
    .map(([name, wire]) => `${name} = todouble(Attributes['${wire}'])`)
    .join(',\n             ')
  return `
    OTelLogs
    | where tostring(Attributes['event.name']) == 'usage_signal' or Body == 'usage_signal'
    | where tostring(ResourceAttributes['tokenscope.instance_id']) == '${sessionId}'
    ${sinceClause}
    ${eventWindowClause(window)}
    | project _ts = TimeGenerated,
             _req = tostring(Attributes['request_id']),
             ${sigProject}
  `.trim()
}

export function parseSignalRows(
  columnNames: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  counters?: ParseCounters,
): SignalRecord[] {
  const idx = (n: string) => columnNames.indexOf(n)
  const iTs = idx('_ts')
  const iReq = idx('_req')
  const signalIdx = Object.keys(SIGNAL_WIRE_COLUMNS).map((name) => [name, idx(name)] as const)
  const out: SignalRecord[] = []
  for (const row of rows) {
    const tsRaw = iTs >= 0 ? row[iTs] : null
    let tsEvent: string
    if (tsRaw instanceof Date && Number.isFinite(tsRaw.getTime())) {
      tsEvent = tsRaw.toISOString()
    } else if (tsRaw != null && String(tsRaw) && Number.isFinite(new Date(String(tsRaw)).getTime())) {
      tsEvent = String(tsRaw)
    } else {
      if (counters) counters.skippedNoTimestamp += 1
      continue
    }
    const runRaw = iReq >= 0 ? row[iReq] : null
    let sourceRunId: string | undefined
    if (runRaw != null && String(runRaw)) {
      const bounded = boundIdentifier(String(runRaw), MAX_SOURCE_RUN_ID_LENGTH, SAFE_IDENTIFIER_RE)
      if (bounded !== null) sourceRunId = bounded
      else if (counters) counters.rejectedSourceRunId += 1
    }
    for (const [name, ci] of signalIdx) {
      if (ci < 0) continue
      const raw = row[ci]
      if (raw == null || raw === '') continue
      const value = Number(raw)
      if (!Number.isFinite(value) || value < 0) continue
      out.push({ signalName: name, value, tsEvent, ...(sourceRunId ? { sourceRunId } : {}) })
    }
  }
  return out
}

export function buildInstancePresenceKql(instanceId: string, hours: number): string {
  // why(security): self-guard the interpolated id; the builder is exported, so a future caller must not reopen the KQL injection hole.
  assertSafeSessionId(instanceId)
  const h = Math.min(Math.max(Math.floor(hours), 1), 24 * 90)
  return `
    OTelLogs
    | where TimeGenerated > ago(${h}h)
    | where tostring(ResourceAttributes['tokenscope.instance_id']) == '${instanceId}'
    | summarize Records = count(),
                UsageRecords = countif(tostring(Attributes['event.name']) == 'api_request' or tostring(Body) == 'api_request'),
                FirstSeen = min(TimeGenerated),
                LastSeen = max(TimeGenerated)
  `.trim()
}

export const API_REQUEST_ROW_KQL = "tostring(Attributes['event.name']) == 'api_request' or Body == 'api_request'"

export const CLAUDE_TOKEN_ATTRIBUTES = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'] as const

export function possibleUsageRowKql(): string {
  const tokenBearing = (attrs: readonly string[]) => attrs.map((a) => `tolong(Attributes['${a}']) > 0`).join(' or ')
  const claude = `(${API_REQUEST_ROW_KQL}) or ${tokenBearing(CLAUDE_TOKEN_ATTRIBUTES)}`
  if (!copilotNativeOtelEnabled()) return claude
  const genai = `tostring(Attributes['gen_ai.operation.name']) == '${GENAI_OPERATION}' or ${tokenBearing(GENAI_TOKEN_UNIT_MAP.map((m) => m.attr))}`
  return `${claude} or ${genai}`
}

export function buildUsageArrivalKql(opts: {
  windowMinutes: number
  settleMinutes: number
  storedWindowMinutes: number
}): string {
  const w = Math.min(Math.max(Math.floor(opts.windowMinutes), 1), 24 * 60)
  const g = Math.min(Math.max(Math.floor(opts.settleMinutes), 0), w)
  const s = Math.min(Math.max(Math.floor(opts.storedWindowMinutes), w), 24 * 60)
  return `
    OTelLogs
    | extend _ingested = ingestion_time()
    | where _ingested > ago(${s}m)
    | extend _settledUsage = _ingested <= ago(${g}m) and (${possibleUsageRowKql()})
    | summarize Records = count(),
                SettledUsageRecords = countif(_settledUsage),
                NewestSettledUsageAt = maxif(_ingested, _settledUsage)
  `.trim()
}

export const USAGE_ARRIVAL_KQL_PROJECTION = ['Records', 'SettledUsageRecords', 'NewestSettledUsageAt'] as const

export function parseUsageArrivalRow(
  columnNames: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): StoredUsageArrival {
  if (rows.length !== 1) throw new Error(`usage-arrival result has ${rows.length} rows, expected exactly 1`)
  const row = rows[0]!
  const num = (n: string): number => {
    const i = columnNames.indexOf(n)
    if (i < 0 || i >= row.length) throw new Error(`usage-arrival result has no ${n} column`)
    const raw = row[i]
    const v =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'bigint'
          ? Number(raw)
          : typeof raw === 'string' && raw.trim() !== ''
            ? Number(raw)
            : Number.NaN
    if (!Number.isFinite(v) || v < 0) throw new Error(`usage-arrival result has an unusable ${n} value`)
    return Math.trunc(v)
  }
  const records = num('Records')
  const settledUsageRecords = num('SettledUsageRecords')
  const at = columnNames.indexOf('NewestSettledUsageAt')
  if (at < 0 || at >= row.length) throw new Error('usage-arrival result has no NewestSettledUsageAt column')
  const rawAt = row[at]
  const atMs =
    rawAt instanceof Date ? rawAt.getTime() : typeof rawAt === 'string' && rawAt !== '' ? Date.parse(rawAt) : Number.NaN
  if (settledUsageRecords > 0 && !Number.isFinite(atMs)) {
    throw new Error('usage-arrival result has an unusable NewestSettledUsageAt value')
  }
  return {
    records,
    settledUsageRecords,
    newestSettledUsageAt: settledUsageRecords > 0 ? new Date(atMs).toISOString() : null,
  }
}

export function parseInstancePresenceRow(
  columnNames: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): InstancePresence {
  const row = rows[0]
  const idx = (n: string) => columnNames.indexOf(n)
  const num = (n: string): number => {
    const i = idx(n)
    if (!row || i < 0) return 0
    const v = Number(row[i] ?? 0)
    return Number.isFinite(v) ? Math.trunc(v) : 0
  }
  const iso = (n: string): string | null => {
    const i = idx(n)
    if (!row || i < 0) return null
    const v = row[i]
    if (v instanceof Date && Number.isFinite(v.getTime())) return v.toISOString()
    if (v != null && String(v) && Number.isFinite(new Date(String(v)).getTime())) return String(v)
    return null
  }
  return {
    records: num('Records'),
    usageRecords: num('UsageRecords'),
    firstSeen: iso('FirstSeen'),
    lastSeen: iso('LastSeen'),
  }
}

export const PRESENCE_KQL_PROJECTION = ['Records', 'UsageRecords', 'FirstSeen', 'LastSeen'] as const

function buildListSessionsKql(emails: string[], lookbackDays: number, limit: number): string {
  // why(security): drop any email with a quote or backslash, the only KQL string-literal break-out characters.
  const inList = emails
    .filter((e) => !/['\\]/.test(e))
    .map((e) => `'${e}'`)
    .join(', ')
  return `
    OTelLogs
    | where TimeGenerated > ago(${lookbackDays}d)
    | where tostring(Attributes['event.name']) == 'api_request'
    | where tostring(Attributes['user.email']) in~ (${inList})
    | extend _inst = tostring(ResourceAttributes['tokenscope.instance_id']),
             _csid = tostring(Attributes['session.id']),
             _email = tostring(Attributes['user.email'])
    | where isnotempty(_inst)
    | extend _conv = iff(isnotempty(_csid), _csid, _inst)
    | summarize FirstEvent = min(TimeGenerated), LastEvent = max(TimeGenerated),
                Tokens = sum(tolong(Attributes['input_tokens']) + tolong(Attributes['output_tokens'])
                           + tolong(Attributes['cache_read_tokens']) + tolong(Attributes['cache_creation_tokens'])),
                CostUsd = sum(todouble(Attributes['cost_usd'])),
                Models = make_set(tostring(Attributes['model'])),
                InstanceId = take_any(_inst)
      by SessionId = _conv, Email = _email
    | top ${limit} by LastEvent desc
  `.trim()
}

export function parseSessionSummaryRows(
  columnNames: string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
): SessionSummary[] {
  const idx = (n: string) => columnNames.indexOf(n)
  const iSid = idx('SessionId'), iEmail = idx('Email'), iFirst = idx('FirstEvent')
  const iLast = idx('LastEvent'), iTok = idx('Tokens'), iCost = idx('CostUsd'), iModels = idx('Models')
  const iInst = idx('InstanceId')
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''))
  const out: SessionSummary[] = []
  for (const row of rows) {
    const sessionId = iSid >= 0 ? String(row[iSid] ?? '') : ''
    if (!sessionId) continue
    let models: string[] = []
    const raw = iModels >= 0 ? row[iModels] : null
    if (Array.isArray(raw)) models = raw.map(String)
    else if (typeof raw === 'string') { try { const p = JSON.parse(raw); if (Array.isArray(p)) models = p.map(String) } catch { /* ignore */ } }
    const instRaw = iInst >= 0 ? row[iInst] : null
    out.push({
      sessionId,
      ...(instRaw != null && String(instRaw) ? { instanceId: String(instRaw) } : {}),
      email: iEmail >= 0 ? String(row[iEmail] ?? '') : '',
      firstEvent: iso(iFirst >= 0 ? row[iFirst] : null),
      lastEvent: iso(iLast >= 0 ? row[iLast] : null),
      tokens: iTok >= 0 ? Math.trunc(Number(row[iTok] ?? 0)) : 0,
      costUsd: iCost >= 0 ? Number(row[iCost] ?? 0) : 0,
      models,
    })
  }
  return out
}

// why(provider): columnDescriptors can carry blank names; require every name to be non-empty or fall back to the positional projection, else every row parses as zero.
function usableColumnNames(
  descriptors: ReadonlyArray<{ name?: string | null }> | undefined,
): string[] | null {
  if (!descriptors || descriptors.length === 0) return null
  const names = descriptors.map((c) => c.name ?? '')
  return names.every((n) => n.length > 0) ? names : null
}

export class LogAnalyticsReader implements TelemetryReader {
  // why(perf): memoise the SDK handle; a new DefaultAzureCredential per call re-ran the managed-identity chain for every instance read.
  private clientPromise: Promise<{
    client: import('@azure/monitor-query').LogsQueryClient
    LogsQueryResultStatus: typeof import('@azure/monitor-query').LogsQueryResultStatus
    Durations: typeof import('@azure/monitor-query').Durations
  }> | null = null

  constructor(
    private readonly workspaceId: string,
    private readonly opts: { miClientId?: string; lookbackDays?: number; queryEndpoint?: string } = {},
  ) {}

  private getClient() {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        const { LogsQueryClient, LogsQueryResultStatus, Durations } = await import('@azure/monitor-query')
        const { DefaultAzureCredential } = await import('@azure/identity')
        const credential = new DefaultAzureCredential(
          this.opts.miClientId ? { managedIdentityClientId: this.opts.miClientId } : {},
        )
        // why(provider): leave queryEndpoint empty; api.monitor.azure.com does not serve the Log Analytics query path and 404s.
        const client = this.opts.queryEndpoint
          ? new LogsQueryClient(credential, { endpoint: this.opts.queryEndpoint })
          : new LogsQueryClient(credential)
        return { client, LogsQueryResultStatus, Durations }
      })()
      this.clientPromise.catch(() => {
        this.clientPromise = null
      })
    }
    return this.clientPromise
  }

  private resolveLookbackDays(): number {
    return resolveLookbackDays(this.opts.lookbackDays)
  }

  get appliedLookbackDays(): number {
    return this.resolveLookbackDays()
  }

  async getSessionUsage(
    sessionId: string,
    sinceTsEvent?: Date,
    callerCounters?: ParseCounters,
    window?: EventWindow,
    lateArrivals = false,
  ): Promise<UsageRecord[]> {
    assertSafeSessionId(sessionId)
    const { client, LogsQueryResultStatus, Durations } = await this.getClient()
    const lookbackDays = this.resolveLookbackDays()
    if (!sinceTsEvent && !window) {
      console.warn(
        `[log-analytics-reader] no-watermark scan for ${sessionId} capped at ${lookbackDays}d — older events are not read`,
      )
    }
    const result = await client.queryWorkspace(
      this.workspaceId,
      buildSessionUsageKql(sessionId, sinceTsEvent, window, lateArrivals),
      queryTimespan(lookbackDays, Durations, window),
      queryOptions(window),
    )
    if (result.status !== LogsQueryResultStatus.Success) {
      throw new Error(`Log Analytics query did not succeed (status=${result.status})`)
    }
    const table = result.tables[0]
    const counters = emptyParseCounters()
    if (!table) {
      if (callerCounters) mergeParseCounters(callerCounters, counters)
      return []
    }
    const names = usableColumnNames(table.columnDescriptors)
    const records = parseLogAnalyticsRows(
      names ?? [...KQL_PROJECTION],
      table.rows as ReadonlyArray<ReadonlyArray<unknown>>,
      counters,
    )
    if (counters.skippedNoTimestamp > 0) {
      console.warn(
        `[log-analytics-reader] ${counters.skippedNoTimestamp} row(s) with no parseable TsEvent skipped for ${sessionId} (ING-9)`,
      )
    }
    if (copilotNativeOtelEnabled()) {
      try {
        const genai = await client.queryWorkspace(this.workspaceId, buildSessionUsageKqlGenAI(sessionId, sinceTsEvent, window),
          queryTimespan(lookbackDays, Durations, window),
          queryOptions(window),
        )
        if (genai.status !== LogsQueryResultStatus.Success) {
          console.warn(`[log-analytics-reader] native-GenAI query non-success (status=${genai.status}) for ${sessionId}; Claude read unaffected`)
        } else if (genai.tables[0]) {
          const gnames = genai.tables[0].columnDescriptors.map((c) => c.name ?? '')
          const gCounters = emptyParseCounters()
          records.push(
            ...parseLogAnalyticsRows(
              gnames.length ? gnames : [...KQL_PROJECTION],
              genai.tables[0].rows as ReadonlyArray<ReadonlyArray<unknown>>,
              gCounters,
            ),
          )
          if (gCounters.skippedNoTimestamp > 0) {
            console.warn(`[log-analytics-reader] ${gCounters.skippedNoTimestamp} native-GenAI row(s) with no parseable TsEvent skipped for ${sessionId} (ING-9)`)
          }
          mergeParseCounters(counters, gCounters)
        }
      } catch (err) {
        console.warn(
          `[log-analytics-reader] native-GenAI query failed for ${sessionId}; Claude read unaffected: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    if (callerCounters) mergeParseCounters(callerCounters, counters)
    return records
  }

  async usageArrival(opts: {
    windowMinutes: number
    settleMinutes: number
    storedWindowMinutes: number
    timeoutMs: number
  }): Promise<StoredUsageArrival> {
    const { client, LogsQueryResultStatus } = await this.getClient()
    const result = await client.queryWorkspace(
      this.workspaceId,
      buildUsageArrivalKql(opts),
      // why(provider): the outer bound is on event time but the KQL filters on ingestion time, so it must reach back as far as the scheduled read.
      { duration: `P${this.resolveLookbackDays()}D` },
      {
        abortSignal: AbortSignal.timeout(opts.timeoutMs),
        serverTimeoutInSeconds: Math.max(1, Math.ceil(opts.timeoutMs / 1000)),
      },
    )
    if (result.status !== LogsQueryResultStatus.Success) {
      throw new Error(`Log Analytics usage-arrival query did not succeed (status=${result.status})`)
    }
    const table = result.tables[0]
    if (!table) throw new Error('Log Analytics usage-arrival query returned no result table')
    const rows = table.rows as ReadonlyArray<ReadonlyArray<unknown>>
    const names = usableColumnNames(table.columnDescriptors)
    if (names !== null) return parseUsageArrivalRow(names, rows)
    if (rows[0]?.length !== USAGE_ARRIVAL_KQL_PROJECTION.length) {
      throw new Error('Log Analytics usage-arrival query returned a table with no usable columns')
    }
    return parseUsageArrivalRow(USAGE_ARRIVAL_KQL_PROJECTION, rows)
  }

  async getSignalUsage(
    sessionId: string,
    sinceTsEvent?: Date,
    callerCounters?: ParseCounters,
    window?: EventWindow,
  ): Promise<SignalRecord[]> {
    assertSafeSessionId(sessionId)
    const { client, LogsQueryResultStatus, Durations } = await this.getClient()
    const lookbackDays = this.resolveLookbackDays()
    const result = await client.queryWorkspace(
      this.workspaceId,
      buildSignalUsageKql(sessionId, sinceTsEvent, window),
      queryTimespan(lookbackDays, Durations, window),
      queryOptions(window),
    )
    if (result.status !== LogsQueryResultStatus.Success) {
      throw new Error(`Log Analytics signal query did not succeed (status=${result.status})`)
    }
    const table = result.tables[0]
    const counters = emptyParseCounters()
    if (!table) {
      if (callerCounters) mergeParseCounters(callerCounters, counters)
      return []
    }
    const names = usableColumnNames(table.columnDescriptors)
    const records = parseSignalRows(
      names ?? [...SIGNAL_KQL_PROJECTION],
      table.rows as ReadonlyArray<ReadonlyArray<unknown>>,
      counters,
    )
    if (counters.skippedNoTimestamp > 0) {
      console.warn(
        `[log-analytics-reader] ${counters.skippedNoTimestamp} signal row(s) with no parseable TsEvent skipped for ${sessionId} (ING-9)`,
      )
    }
    if (callerCounters) mergeParseCounters(callerCounters, counters)
    return records
  }

  async instancePresence(instanceId: string, hours: number): Promise<InstancePresence> {
    assertSafeSessionId(instanceId)
    const { client, LogsQueryResultStatus } = await this.getClient()
    const h = Math.min(Math.max(Math.floor(hours), 1), 24 * 90)
    const result = await client.queryWorkspace(this.workspaceId, buildInstancePresenceKql(instanceId, h), {
      duration: `PT${h}H`,
    })
    if (result.status !== LogsQueryResultStatus.Success) {
      throw new Error(`Log Analytics instance-presence query did not succeed (status=${result.status})`)
    }
    const table = result.tables[0]
    if (!table) throw new Error('Log Analytics instance-presence query returned no result table')
    const names = usableColumnNames(table.columnDescriptors)
    const usable = names !== null && names.includes('Records')
    return parseInstancePresenceRow(
      usable ? names! : [...PRESENCE_KQL_PROJECTION],
      table.rows as ReadonlyArray<ReadonlyArray<unknown>>,
    )
  }

  async listSessions(
    emails: string[],
    opts: { lookbackDays?: number; limit?: number } = {},
  ): Promise<SessionSummary[]> {
    if (emails.length === 0) return []
    const { client, LogsQueryResultStatus } = await this.getClient()
    const lookback = opts.lookbackDays ?? 30
    const kql = buildListSessionsKql(emails, lookback, opts.limit ?? 100)
    const result = await client.queryWorkspace(this.workspaceId, kql, { duration: `P${lookback}D` })
    if (result.status !== LogsQueryResultStatus.Success) {
      throw new Error(`Log Analytics listSessions did not succeed (status=${result.status})`)
    }
    const table = result.tables[0]
    if (!table) return []
    const names = usableColumnNames(table.columnDescriptors)
    return parseSessionSummaryRows(
      names ?? table.columnDescriptors.map((c) => c.name ?? ''),
      table.rows as ReadonlyArray<ReadonlyArray<unknown>>,
    )
  }

  async healthCheck(opts: { timeoutMs?: number } = {}): Promise<ReaderHealth> {
    const start = Date.now()
    const timeoutMs = opts.timeoutMs ?? HEALTHCHECK_TIMEOUT_MS
    try {
      const { client, LogsQueryResultStatus } = await this.getClient()
      const result = await client.queryWorkspace(
        this.workspaceId,
        'OTelLogs | where TimeGenerated > ago(1h) | take 1',
        { duration: 'PT1H' },
        {
          abortSignal: AbortSignal.timeout(timeoutMs),
          serverTimeoutInSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
        },
      )
      const ok = result.status === LogsQueryResultStatus.Success
      return {
        ok,
        kind: 'log-analytics',
        latencyMs: Date.now() - start,
        error: ok ? undefined : `query status=${result.status}`,
      }
    } catch (err) {
      // why(security): this resolves with the raw error, so the caller's redaction never runs; an SDK error can carry the workspace id or endpoint.
      const { reason, correlationId } = classifyProbeError(err, 'telemetry-reader:log-analytics')
      return {
        ok: false,
        kind: 'log-analytics',
        latencyMs: Date.now() - start,
        error: reason,
        correlationId,
      }
    }
  }

  async billableIngestionLast24h(opts: { timeoutMs?: number } = {}): Promise<IngestionLast24h> {
    const start = Date.now()
    const timeoutMs = opts.timeoutMs ?? HEALTHCHECK_TIMEOUT_MS
    try {
      const { client, LogsQueryResultStatus } = await this.getClient()
      const result = await client.queryWorkspace(this.workspaceId, BILLABLE_INGESTION_LAST_24H_KQL, { duration: 'P1D' }, {
        abortSignal: AbortSignal.timeout(timeoutMs),
        serverTimeoutInSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
      })
      if (result.status !== LogsQueryResultStatus.Success) {
        return { megabytes: null, kind: 'log-analytics', latencyMs: Date.now() - start, error: `query status=${result.status}` }
      }
      const raw = result.tables[0]?.rows[0]?.[0]
      const megabytes = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
      if (!Number.isFinite(megabytes) || megabytes < 0) {
        return { megabytes: null, kind: 'log-analytics', latencyMs: Date.now() - start, error: 'no-value' }
      }
      return { megabytes, kind: 'log-analytics', latencyMs: Date.now() - start }
    } catch (err) {
      const { reason, correlationId } = classifyProbeError(err, 'telemetry-reader:billable-ingestion')
      return { megabytes: null, kind: 'log-analytics', latencyMs: Date.now() - start, error: reason, correlationId }
    }
  }

  async diagnosticOtelLogs(opts: { hours?: number; limit?: number } = {}): Promise<DiagnosticOtelLogs> {
    const hours = Math.min(Math.max(Math.floor(opts.hours ?? 24), 1), 168)
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20), 1), 100)
    const duration = `PT${hours}H`
    const queries: Array<{ label: string; kql: string }> = [
      { label: 'reachability', kql: 'print probe=1' },
      { label: 'all-tables', kql: `union withsource=T * | where TimeGenerated > ago(${hours}h) | summarize n=count() by T | order by n desc` },
      {
        label: 'by-instance',
        // why(provider): `last` is a reserved KQL word; use lastSeen.
        kql:
          `OTelLogs | where TimeGenerated > ago(${hours}h) ` +
          `| summarize records=count(), lastSeen=max(TimeGenerated) ` +
          `by instance=tostring(ResourceAttributes['tokenscope.instance_id']), tool=tostring(ResourceAttributes['tool']) ` +
          `| order by records desc`,
      },
      {
        label: 'recent-rows',
        kql:
          `OTelLogs | where TimeGenerated > ago(${hours}h) ` +
          `| project TimeGenerated, instance=tostring(ResourceAttributes['tokenscope.instance_id']), ` +
          `body=substring(tostring(Body), 0, 200) ` +
          `| order by TimeGenerated desc | take ${limit}`,
      },
    ]

    const dnsPromises = (await import('node:dns')).promises
    const isPrivateIp = (ip: string) =>
      /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    const dnsTargets = [
      'api.loganalytics.io',
      `${this.workspaceId}.oms.opinsights.azure.com`,
      `${this.workspaceId}.ods.opinsights.azure.com`,
      `${this.workspaceId}.agentsvc.azure-automation.net`,
      'api.monitor.azure.com',
      'global.in.ai.monitor.azure.com',
      'profiler.monitor.azure.com',
      'live.monitor.azure.com',
      'diagservices-query.monitor.azure.com',
      'snapshot.monitor.azure.com',
      'scadvisorcontentpl.blob.core.windows.net',
      'global.handler.control.monitor.azure.com',
    ]
    const dns: Array<{ host: string; addresses?: string[]; resolvesPrivate?: boolean; error?: string }> = []
    for (const host of dnsTargets) {
      try {
        const addrs = await dnsPromises.lookup(host, { all: true })
        const ips = addrs.map((a) => a.address)
        dns.push({ host, addresses: ips, resolvesPrivate: ips.some(isPrivateIp) })
      } catch (err) {
        dns.push({ host, error: err instanceof Error ? err.message : String(err) })
      }
    }

    const base = {
      hours,
      limit,
      workspaceId: this.workspaceId,
      duration,
      queryEndpointNote: this.opts.queryEndpoint
        ? `LogsQueryClient endpoint override = ${this.opts.queryEndpoint}`
        : 'LogsQueryClient uses its default endpoint https://api.loganalytics.io (no override configured)',
      dns,
    }
    let handle: Awaited<ReturnType<LogAnalyticsReader['getClient']>>
    try {
      handle = await this.getClient()
    } catch (err) {
      return { ...base, clientError: serializeQueryError(err), queries: [] }
    }
    const { client, LogsQueryResultStatus } = handle

    const results: DiagnosticQueryResult[] = []
    for (const q of queries) {
      const started = Date.now()
      try {
        const res = await client.queryWorkspace(this.workspaceId, q.kql, { duration })
        let columns: string[] = []
        let rows: Array<Record<string, unknown>> = []
        if (res.status === LogsQueryResultStatus.Success) {
          const table = res.tables[0]
          if (table) {
            columns = table.columnDescriptors.map((c) => c.name ?? '')
            const tableRows = table.rows as ReadonlyArray<ReadonlyArray<unknown>>
            rows = tableRows.map((row) => {
              const obj: Record<string, unknown> = {}
              columns.forEach((n, i) => {
                obj[n] = row[i]
              })
              return obj
            })
          }
        }
        const partialError = (res as { partialError?: unknown }).partialError
        results.push({
          label: q.label,
          kql: q.kql,
          ok: res.status === LogsQueryResultStatus.Success,
          status: String(res.status),
          latencyMs: Date.now() - started,
          partialError: partialError ? serializeQueryError(partialError) : undefined,
          columns,
          rows,
        })
      } catch (err) {
        results.push({
          label: q.label,
          kql: q.kql,
          ok: false,
          latencyMs: Date.now() - started,
          error: serializeQueryError(err),
        })
      }
    }
    return { ...base, queries: results }
  }
}

export interface DiagnosticQueryResult {
  label: string
  kql: string
  ok: boolean
  status?: string
  latencyMs: number
  partialError?: Record<string, unknown>
  error?: Record<string, unknown>
  columns?: string[]
  rows?: Array<Record<string, unknown>>
}

export interface DiagnosticOtelLogs {
  hours: number
  limit: number
  workspaceId: string
  duration: string
  queryEndpointNote: string
  dns: Array<{ host: string; addresses?: string[]; resolvesPrivate?: boolean; error?: string }>
  clientError?: Record<string, unknown>
  queries: DiagnosticQueryResult[]
}

// why(security): leave out the request and response objects, they carry the Authorization header.
export function serializeQueryError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { value: String(err) }
  const e = err as Error & {
    code?: unknown
    statusCode?: unknown
    details?: unknown
    innererror?: unknown
  }
  const out: Record<string, unknown> = { name: e.name, message: e.message }
  if (e.code !== undefined) out.code = e.code
  if (e.statusCode !== undefined) out.statusCode = e.statusCode
  for (const k of ['details', 'innererror'] as const) {
    if (e[k] !== undefined) {
      try {
        out[k] = JSON.parse(JSON.stringify(e[k]))
      } catch {
        out[k] = String(e[k])
      }
    }
  }
  if (e.stack) out.stack = e.stack.split('\n').slice(0, 6).join('\n')
  return out
}

export function getTelemetryReader(opts: { lookbackDays?: number } = {}): TelemetryReader {
  if (process.env.NUXT_TELEMETRY_READER === 'log-analytics') {
    const workspaceId = process.env.NUXT_LOG_ANALYTICS_WORKSPACE_ID
    if (!workspaceId) {
      throw new Error('NUXT_LOG_ANALYTICS_WORKSPACE_ID not set — LogAnalyticsReader has no workspace')
    }
    const readerOpts = {
      lookbackDays: opts.lookbackDays,
      miClientId: process.env.NUXT_AZURE_MI_CLIENT_ID,
      queryEndpoint: process.env.NUXT_AZURE_MONITOR_QUERY_ENDPOINT,
    }
    return memoisedReader(
      ['log-analytics', workspaceId, readerOpts.miClientId, readerOpts.queryEndpoint, readerOpts.lookbackDays],
      () => new LogAnalyticsReader(workspaceId, readerOpts),
    )
  }
  const endpoint = process.env.NUXT_AZURE_MONITOR_ENDPOINT
  if (!endpoint) {
    throw new Error('NUXT_AZURE_MONITOR_ENDPOINT not set — local telemetry reader has no source')
  }
  return memoisedReader(['local', endpoint], () => new LocalCollectorReader(endpoint))
}

const readerCache = new Map<string, TelemetryReader>()

function memoisedReader(key: ReadonlyArray<string | number | undefined>, build: () => TelemetryReader): TelemetryReader {
  const k = JSON.stringify(key)
  let reader = readerCache.get(k)
  if (!reader) {
    reader = build()
    readerCache.set(k, reader)
  }
  return reader
}

export function resetTelemetryReaderCache(): void {
  readerCache.clear()
}
