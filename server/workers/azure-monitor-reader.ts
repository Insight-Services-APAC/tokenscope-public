import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { rateCardScopeKey } from '../admin/rate-card-scope'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import * as schemaImport from '../../drizzle/schema'
import {
  type EventWindow,
  type TelemetryReader,
  type UsageRecord,
  type ParseCounters,
  emptyParseCounters,
} from '../azure/reader'
import type { SourceCoverage } from '../azure/dcr-metrics'
import { recordAuditEvent } from '../db/audit'
import { reportCondition, clearCondition, type ConditionKindName } from '../alerts'
import { canonicaliseEmail } from '../../shared/identity/email'
import { sweepStaleDismissals } from '../utils/stale-dismissals'
import { loadLifecyclePolicyResolver } from '../db/project-lifecycle-policy'
import { notifyProjectEndedRetag } from '../notifications/project-lifecycle'
import { coveredDaysFor } from '../usage/own-choice'
import { refreshOpenAiRemainders, lockOpenAiUsageDays } from '../usage/openai-reconciliation'
import { CODEX_THREAD_QUERY_SOURCE, type CodexCostSource } from '../../shared/usage/openai-surface'
import { codexPreviousObservation } from '../usage/codex-thread-interval'
import { sessionTagXactLock } from '../db/advisory-lock'
import { applySessionWork, loadSessionWork } from '../work/join'
import { fillSessionRepo } from '../work/session-repo'
import { pgErrorCode } from '../db/pg-error'
import {
  autoClassificationOn,
  bindingAt,
  isFingerprint,
  loadBindingHistory,
  projectIdByCodeHash,
  type BindingInterval,
} from '../usage/auto-placement'
import { loadActivityVocabulary, matchActivityVocabulary, type ActivityVocabulary } from '../utils/activity-vocabulary'
import {
  tokenTypePriority,
  planSpanCosting,
  replanAgainstBooked,
  tallySpanPlan,
  emptyCostingRungCounts,
  microsToUsd,
  usdToMicros,
  type BookedSpan,
  type CostingRungCounts,
  type SpanCostPlan,
  type SpanRow,
} from '../usage/span-costing'
import { WHOLE_PROMPT_INPUT_TOOL } from '../../shared/usage/provider-capabilities'
import { REPORTED_INPUT_KEY, withFreshCopilotInput, type FreshInputRecord } from '../usage/copilot-fresh-input'
import { describeError } from '../utils/redact-probe-error'

export interface TelemetryOnlyRegionDay {
  regionId: string
  day: string
  totalUsd: string
}

export interface JoinResult {
  sessionsProcessed: number
  attributionRowsWritten: number
  usageRowsFetched: number
  newEventsSeen: number
  sourceCoverage?: SourceCoverage | null
  staleDismissalsReturned: number
  spansSkippedNoRateCard: number
  parseCounters: ParseCounters
  telemetryOnlySpend: TelemetryOnlyRegionDay[]
  spansSpilledUnauthorized: number
  sessionRecordsRepointed: number
  sessionReportsRefused: number
  projectFallbackRetries: number
  spansSpilledEnded: number
  errors: number
  deepRescan: boolean
  signalRowsWritten: number
  signalErrors: number
  selectionCapHit?: number | null
  lookbackDaysApplied?: number | null
  scoped?: boolean
  costingRungs: CostingRungCounts
  devicesSelected: number
  devicesAttempted: number
  deadlineHit: boolean
  oldestReadAgeMinutes: number | null
  devicesNeverRead: number
  rotationStampFailed: boolean
  heapUsedPeakMb: number | null
}

export const JOINER_CONCURRENCY = 3
export const JOINER_DEADLINE_MS = 80_000

export const JOINER_PROVISIONAL_EVERY = 10

export function countNewerThanWatermark(
  usage: ReadonlyArray<{ tsEvent: string }>,
  watermark: Date | undefined,
): number {
  if (!watermark) return usage.length
  const wm = watermark.getTime()
  let n = 0
  for (const u of usage) {
    if (new Date(u.tsEvent).getTime() > wm) n += 1
  }
  return n
}

export interface JoinOptions {
  sessionIds?: string[]
  sinceMs?: number
  now?: Date
  deepRescan?: boolean
  window?: EventWindow
  selectionCapHit?: number | null
  scoped?: boolean
  sourceCoverage?: SourceCoverage | null
  stampReadAt?: boolean
  clock?: () => number
  startedAtMs?: number
  noRereadMark?: boolean
}

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000

const DEFAULT_LIVE_BEARER_HOURS = 24 * 14
const MIN_LIVE_BEARER_HOURS = 1
const MAX_LIVE_BEARER_HOURS = 24 * 90

export interface JoinableSelection {
  ids: string[]
  capHit: number | null
}

async function auditFailSoft(
  db: PostgresJsDatabase<typeof schema>,
  input: Parameters<typeof recordAuditEvent>[1],
): Promise<void> {
  try {
    await recordAuditEvent(db, input)
  } catch (err) {
    console.warn(`[azure-monitor-read] audit write failed (${input.eventType}); continuing: ${describeError(err)}`)
  }
}

// why(provider): one GitHub AI credit is $0.01 (one cent), not 0.01 cent.
const COPILOT_AI_CREDIT_USD = 0.01

export function computeCopilotCost(nanoAiu: number | undefined): string | null {
  if (nanoAiu == null || !Number.isFinite(nanoAiu) || nanoAiu <= 0) return null
  const cost = (nanoAiu / 1e9) * COPILOT_AI_CREDIT_USD
  if (cost < 0.0000005) return null
  if (usdToMicros(cost) === null) return null
  return cost.toFixed(6)
}


function computeCopilotCreditQty(nanoAiu: number | undefined): string | null {
  if (nanoAiu == null || !Number.isFinite(nanoAiu) || nanoAiu <= 0) return null
  const credits = nanoAiu / 1e9
  if (credits < 0.0000005) return null
  return credits.toFixed(6)
}

export type BillingLane = 'provider-billed' | 'self-billed' | 'unknown'

async function loadEnterpriseAddressSet(
  db: PostgresJsDatabase<typeof schema>,
  teammateId: string,
): Promise<Set<string>> {
  const rows = await db.execute<{ addr: string | null }>(sql`
    SELECT t.email AS addr FROM teammate t WHERE t.id = ${teammateId}::uuid
    UNION ALL
    SELECT m.identifier AS addr FROM teammate_identity_map m
     WHERE m.teammate_id = ${teammateId}::uuid
       AND m.system = 'claude-code'
       AND m.identifier_kind = 'email'
       AND m.is_enterprise = true
  `)
  const set = new Set<string>()
  for (const r of rows) {
    const canon = canonicaliseEmail(r.addr)
    if (canon) set.add(canon)
  }
  return set
}

export function classifyBillingLane(
  emittingEmail: string | undefined,
  enterpriseAddresses: ReadonlySet<string>,
): BillingLane {
  const canon = canonicaliseEmail(emittingEmail)
  if (!canon) return 'unknown'
  return enterpriseAddresses.has(canon) ? 'provider-billed' : 'self-billed'
}

const DAY_MS = 86_400_000
const LIVE_SETTLE_MS = 15 * 60_000
// why(provider): Azure replaces a time older than two days with the arrival time, so an old backfill's request may be stored under a much earlier day.
const STORED_LOOKBACK_MS = 45 * DAY_MS
// why(provider): Anthropic charges a one-hour cache write 2x input and a five-minute one 1.25x; rate cards hold the five-minute price.
const ONE_HOUR_WRITE_EXTRA = 2 / 1.25 - 1

// why(provider): a Codex thread reports its total again and again under one id, so there a repeated id is not a double.
const checked = (u: UsageRecord) => u.backfill === true && !!u.sourceRunId && u.querySource !== CODEX_THREAD_QUERY_SOURCE

const placeOf = (instanceId: string, session: string | null | undefined, ms: number) => `${instanceId}\0${session ?? ''}\0${ms}`

// why(invariant): a transcript's time is never the live event's time, so the ledger's unique key can't see that a backfilled request is already counted; its request id can.
// A request stored in part stays whole, so its missing rows are written. One from the last minutes waits for a later read: its live event may still be on its way.
export async function withoutKnownRequests(
  db: PostgresJsDatabase<typeof schema>,
  device: { instance_id: string; teammate_id: string },
  sent: UsageRecord[],
  now: Date,
): Promise<UsageRecord[]> {
  const usage = sent.filter((u) => !checked(u) || u.imported || Date.parse(u.tsEvent) <= now.getTime() - LIVE_SETTLE_MS)
  const live = new Set<string>()
  const first = new Map<string, { ms: number; place: string }>()
  let from = Infinity
  let to = -Infinity
  for (const u of usage) {
    if (!u.sourceRunId) continue
    if (!u.backfill) live.add(u.sourceRunId)
    if (!checked(u)) continue
    const ms = Date.parse(u.tsEvent)
    const place = placeOf(device.instance_id, u.claudeSessionId, ms)
    const seen = first.get(u.sourceRunId)
    if (!seen || ms < seen.ms || (ms === seen.ms && place < seen.place)) first.set(u.sourceRunId, { ms, place })
    from = Math.min(from, ms)
    to = Math.max(to, ms)
  }
  if (first.size === 0) return usage

  const storedRequests = await db.execute<{ request: string; instance: string; session: string | null; ms: string; type: string }>(sql`
    SELECT DISTINCT source_run_id AS request, COALESCE(emitted_instance_id, instance_id)::text AS instance, claude_session_id AS session,
           (EXTRACT(EPOCH FROM ts_event) * 1000)::bigint::text AS ms, token_type AS type
      FROM attribution_record
     WHERE teammate_id = ${device.teammate_id}::uuid
       AND ts_event BETWEEN ${new Date(from - STORED_LOOKBACK_MS).toISOString()}::timestamptz AND ${new Date(to + DAY_MS).toISOString()}::timestamptz
       AND source_run_id = ANY(${sql.param([...first.keys()])}::text[])`)
  const stored = new Map<string, Map<string, Set<string>>>()
  for (const r of storedRequests) {
    const places = stored.get(r.request) ?? new Map<string, Set<string>>()
    const place = placeOf(r.instance, r.session, Number(r.ms))
    places.set(place, (places.get(place) ?? new Set<string>()).add(r.type))
    stored.set(r.request, places)
  }
  const placeOfRecord = (u: UsageRecord) => placeOf(device.instance_id, u.claudeSessionId, Date.parse(u.tsEvent))
  const incomplete = new Set<string>()
  for (const u of usage) {
    if (!checked(u) || !u.sourceRunId) continue
    const types = stored.get(u.sourceRunId)?.get(placeOfRecord(u))
    if (types && !types.has(u.tokenType)) incomplete.add(`${u.sourceRunId}\0${placeOfRecord(u)}`)
  }

  return usage.filter((u) => {
    if (!checked(u) || !u.sourceRunId) return true
    if (live.has(u.sourceRunId)) return false
    const place = placeOfRecord(u)
    return stored.has(u.sourceRunId) ? incomplete.has(`${u.sourceRunId}\0${place}`) : first.get(u.sourceRunId)!.place === place
  })
}

interface UsagePart {
  session: SessionRow
  usage: UsageRecord[]
  emittedInstanceId: string | null
}

interface SessionRow extends Record<string, unknown> {
  instance_id: string
  teammate_id: string
  region_id: string
  org_unit_id: string
  cost_owning_unit_id: string
  project_code_hash: string
  tool: string
  identity_state: string
  read_age_s: string | null
  reread_from_ms: string | null
}

interface RateLine extends Record<string, unknown> {
  unit: string
  unit_qty: string
  unit_cost_usd: string
  model: string | null
}
interface RateCardWithLines {
  id: string
  version: number
  lines: RateLine[]
}

function claudeSpanKey(rec: UsageRecord): string {
  return `${rec.claudeSessionId ?? ''}\0${rec.tsEvent}\0${rec.sourceRunId ?? ''}`
}

function claudeRowKey(rec: UsageRecord): string {
  return `${rec.tokenType}\0${rec.model}`
}

interface CodexThreadMoney {
  carrier: string
  source?: CodexCostSource
  usdMicros?: number
  creditMicros?: number
}

function codexThreadMoney(rows: UsageRecord[]): CodexThreadMoney | undefined {
  const first = rows[0]
  if (!first || first.querySource !== CODEX_THREAD_QUERY_SOURCE) return
  const { codexCostSource: source, codexUsdMicros: usdMicros, codexCreditMicros: creditMicros } = first
  if (rows.some((r) => r.querySource !== CODEX_THREAD_QUERY_SOURCE ||
      r.codexCostSource !== source || r.codexUsdMicros !== usdMicros ||
      r.codexCreditMicros !== creditMicros)) return
  return {
    carrier: rows.map(claudeRowKey).sort()[0]!,
    source: usdMicros !== undefined ? source : undefined,
    usdMicros: source !== undefined ? usdMicros : undefined,
    creditMicros,
  }
}

function codexPriorObservation(rec: UsageRecord): string | undefined {
  if (rec.querySource === CODEX_THREAD_QUERY_SOURCE) {
    return codexPreviousObservation(rec.codexPreviousObservedAt, rec.tsEvent)
  }
}

function codexComparableDay(rec: UsageRecord, previous = codexPriorObservation(rec)) {
  return rec.querySource !== CODEX_THREAD_QUERY_SOURCE ||
    (previous !== undefined && previous.slice(0, 10) === utcDayOf(rec.tsEvent))
}

type JoinerExec = Pick<PostgresJsDatabase<typeof schema>, 'execute' | 'insert'>

async function fillEmittingIdentity(
  exec: JoinerExec,
  values: typeof schemaImport.attributionRecord.$inferInsert,
): Promise<boolean> {
  const email = values.emittingEmail ?? null
  const orgId = values.emittingOrgId ?? null
  const lane = values.billingLane ?? 'unknown'
  if (email === null && orgId === null && lane === 'unknown') return false
  const updated = await exec.execute(sql`
    UPDATE attribution_record SET
      emitting_email  = COALESCE(attribution_record.emitting_email, ${email}),
      emitting_org_id = COALESCE(attribution_record.emitting_org_id, ${orgId}),
      billing_lane    = CASE WHEN attribution_record.billing_lane = 'unknown'
                             THEN ${lane} ELSE attribution_record.billing_lane END,
      ts_recorded     = now()
    WHERE COALESCE(emitted_instance_id, instance_id) = ${values.emittedInstanceId ?? values.instanceId}::uuid
      AND COALESCE(claude_session_id, '') = COALESCE(${values.claudeSessionId ?? null}, '')
      AND ts_event = ${(values.tsEvent as Date).toISOString()}::timestamptz
      AND token_type = ${values.tokenType}
      AND model = ${values.model}
      AND COALESCE(source_run_id, '') = COALESCE(${values.sourceRunId ?? null}, '')
      AND (
        (emitting_email  IS NULL AND ${email}::text IS NOT NULL)
        OR (emitting_org_id IS NULL AND ${orgId}::text IS NOT NULL)
        OR (billing_lane = 'unknown' AND ${lane}::text <> 'unknown')
      )
    RETURNING id
  `)
  return updated.length > 0
}

const SPAN_LOCK_CLASS = 0x7370616e

async function readBookedSpan(
  exec: JoinerExec,
  instanceId: string,
  rec: UsageRecord,
): Promise<BookedSpan> {
  const claudeSessionId = rec.claudeSessionId ?? ''
  const sourceRunId = rec.sourceRunId ?? ''
  await exec.execute(sql`
    SELECT pg_advisory_xact_lock(
      ${SPAN_LOCK_CLASS}::int,
      hashtext(${instanceId} || '|' || ${claudeSessionId} || '|' || ${rec.tsEvent} || '|' || ${sourceRunId})
    )
  `)
  const rows = await exec.execute<{ token_type: string; model: string; micros: string }>(sql`
    SELECT token_type, model, (cost_usd * 1000000)::bigint::text AS micros
    FROM attribution_record
    WHERE COALESCE(emitted_instance_id, instance_id) = ${instanceId}::uuid
      AND COALESCE(claude_session_id, '') = ${claudeSessionId}
      AND ts_event = ${rec.tsEvent}::timestamptz
      AND COALESCE(source_run_id, '') = ${sourceRunId}
  `)
  let bookedMicros = 0n
  const writtenKeys = new Set<string>()
  for (const r of rows) {
    bookedMicros += BigInt(r.micros)
    writtenKeys.add(`${r.token_type}\0${r.model}`)
  }
  return { bookedMicros, writtenKeys }
}

const TAG_LOCK_TIMEOUT = '15s'
const TAG_LOCK_RETRY_TIMEOUT = '60s'

async function applyManualActivity(
  exec: JoinerExec,
  teammateId: string,
  pending: readonly { values: typeof schemaImport.attributionRecord.$inferInsert }[],
  lockTimeout: string,
  includeInstanceFallback: boolean,
): Promise<void> {
  const convs = [...new Set(pending.map((p) => p.values.claudeSessionId).filter((c): c is string => !!c))]
  const lockIds = includeInstanceFallback
    ? [...new Set(pending.map(({ values }) => values.claudeSessionId ?? values.instanceId))]
    : convs
  if (lockIds.length === 0) return
  await exec.execute(sql`SELECT set_config('lock_timeout', ${lockTimeout}, true)`)
  for (const id of lockIds.sort()) await exec.execute(sessionTagXactLock(id, teammateId))
  await exec.execute(sql`SET LOCAL lock_timeout TO DEFAULT`)
  if (convs.length) applySessionWork(pending, await loadSessionWork(exec, teammateId, convs))
}

const utcDayOf = (ts: string): string => new Date(ts).toISOString().slice(0, 10)

const PERSON_NONE_KEY = '__person_none__'
// why(invariant): work placed by the organisation's binding or the launch claim travels through the same per-project group as a tag, under a key that carries its basis, so membership, end-date spill and the write path are one code path.
const AUTO_KEY_PREFIX = '__auto__'
type AutoBasis = 'repo-binding' | 'launch'
const autoKey = (basis: AutoBasis, codeHash: string): string => `${AUTO_KEY_PREFIX}${basis}:${codeHash}`
function parseAutoKey(key: string): { basis: AutoBasis; codeHash: string } | null {
  if (!key.startsWith(AUTO_KEY_PREFIX)) return null
  const rest = key.slice(AUTO_KEY_PREFIX.length)
  const i = rest.indexOf(':')
  const basis = rest.slice(0, i)
  if (basis !== 'repo-binding' && basis !== 'launch') return null
  return { basis, codeHash: rest.slice(i + 1) }
}

interface SessionAnswer {
  tag: string | null
  dismissed: boolean
}
const NO_ANSWER: SessionAnswer = { tag: null, dismissed: false }
type AnswerRow = { code_hash: string | null; no_project: boolean; dismissed: boolean }
function answerOf(row: AnswerRow | undefined): SessionAnswer {
  if (!row) return NO_ANSWER
  return { tag: row.code_hash ?? (row.no_project ? PERSON_NONE_KEY : null), dismissed: row.dismissed }
}
// why(invariant): the person's tag, "not a project" included, comes before the repository's .tokenscope; a dismissal only answers for work nothing else names.
function placementKey(answer: SessionAnswer, claimed: string | null): string | null {
  return answer.tag ?? claimed ?? (answer.dismissed ? PERSON_NONE_KEY : null)
}
const personOverrode = (answer: SessionAnswer | undefined, claimed: string | undefined): boolean =>
  !!answer?.tag && answer.tag !== claimed
const SESSION_ANSWER_COLUMNS = sql`p.code_hash AS code_hash, ca.no_project AS no_project, ca.dismissed_at IS NOT NULL AS dismissed`

const PROJECT_FALLBACK_ATTEMPTS = 3

class ProjectFallbackMoved extends Error {
  constructor(readonly conversationId: string) {
    super(`project fallback for session ${conversationId} moved under the tag lock`)
  }
}

async function assertProjectFallbackCurrent(
  exec: JoinerExec,
  teammateId: string,
  pending: readonly { rec: UsageRecord; values: typeof schemaImport.attributionRecord.$inferInsert }[],
  grouped: ReadonlyMap<string, SessionAnswer>,
): Promise<void> {
  const convs = [
    ...new Set(
      pending
        .filter((p) => p.values.claudeSessionId && grouped.has(p.values.claudeSessionId))
        .map((p) => p.values.claudeSessionId as string),
    ),
  ]
  if (convs.length === 0) return
  const rows = await exec.execute<AnswerRow & { csid: string }>(sql`
    SELECT ca.claude_session_id AS csid, ${SESSION_ANSWER_COLUMNS}
      FROM session_assignment ca
      LEFT JOIN project p ON p.id = ca.project_id
     WHERE ca.teammate_id = ${teammateId}::uuid
       AND ca.claude_session_id IN (${sql.join(convs.map((c) => sql`${c}`), sql`, `)})
  `)
  const now = new Map<string, SessionAnswer>()
  for (const r of rows) now.set(r.csid, answerOf(r))
  for (const c of convs) {
    const current = now.get(c) ?? NO_ANSWER
    const used = grouped.get(c) ?? NO_ANSWER
    if (current.tag !== used.tag || current.dismissed !== used.dismissed) throw new ProjectFallbackMoved(c)
  }
}

function dedupeSpanRows(rows: readonly SpanRow[]): SpanRow[] {
  const byKey = new Map<string, SpanRow>()
  for (const r of rows) {
    const seen = byKey.get(r.key)
    if (!seen) {
      byKey.set(r.key, r)
      continue
    }
    if (
      seen.rateCardMicros !== null &&
      r.rateCardMicros !== null &&
      r.rateCardMicros > seen.rateCardMicros
    ) {
      byKey.set(r.key, r)
    }
  }
  return [...byKey.values()]
}

export async function selectJoinableInstances(
  db: PostgresJsDatabase<typeof schema>,
  opts: { windowHours?: number; activeMaxAgeHours?: number; liveBearerHours?: number; limit?: number } = {},
): Promise<JoinableSelection> {
  const windowHours = opts.windowHours ?? 24
  const activeMaxAgeHours = opts.activeMaxAgeHours ?? 24 * 30
  const envRaw = process.env.NUXT_JOINER_LIVE_BEARER_HOURS?.trim()
  const envLive = envRaw ? Number(envRaw) : Number.NaN
  if (envRaw && Number.isNaN(envLive) && opts.liveBearerHours === undefined) {
    console.warn(
      `[azure-monitor-read] NUXT_JOINER_LIVE_BEARER_HOURS="${envRaw}" is not a number; using the default ${DEFAULT_LIVE_BEARER_HOURS}h.`,
    )
  }
  const requestedLive = opts.liveBearerHours ?? envLive
  const liveBearerHours = Number.isNaN(requestedLive)
    ? DEFAULT_LIVE_BEARER_HOURS
    : requestedLive < MIN_LIVE_BEARER_HOURS
      ? DEFAULT_LIVE_BEARER_HOURS
      : Math.min(requestedLive, MAX_LIVE_BEARER_HOURS)
  if (!Number.isNaN(requestedLive) && requestedLive !== liveBearerHours) {
    console.warn(
      `[azure-monitor-read] liveBearerHours ${requestedLive} out of range; using ${liveBearerHours} (min ${MIN_LIVE_BEARER_HOURS}, max ${MAX_LIVE_BEARER_HOURS}, default ${DEFAULT_LIVE_BEARER_HOURS}).`,
    )
  }
  const envCap = Number(process.env.NUXT_JOINER_INSTANCE_CAP)
  const limit = opts.limit ?? (Number.isInteger(envCap) && envCap > 0 ? envCap : 500)
  const rows = await db.execute<{ id: string }>(sql`
    SELECT sa.instance_id::text AS id
    FROM instance_attestation sa
    WHERE sa.ts_purged IS NULL
      AND sa.attestation_state IN ('attested', 'unassigned')
      -- why(security): never attribute records from an instance whose teammate was revoked after enrolment.
      AND NOT EXISTS (
        SELECT 1 FROM teammate t
         WHERE t.id = sa.teammate_id AND t.emit_revoked_at IS NOT NULL AND t.emit_revoked_at > sa.ts_start
      )
      AND (
        (sa.ts_actual_end IS NULL
         AND sa.ts_start >= NOW() - (${activeMaxAgeHours} * INTERVAL '1 hour'))
        OR (sa.ts_actual_end IS NULL
            AND sa.last_bearer_at >= NOW() - (${liveBearerHours} * INTERVAL '1 hour'))
        OR (sa.ts_actual_end >= NOW() - (${windowHours} * INTERVAL '1 hour'))
        OR (sa.ts_start >= NOW() - (${windowHours} * INTERVAL '1 hour')
            AND NOT EXISTS (
              SELECT 1 FROM attribution_record ar
               WHERE ar.instance_id = sa.instance_id
            ))
      )
    ORDER BY (sa.identity_state <> 'provisional') DESC,
             ROW_NUMBER() OVER (
               PARTITION BY sa.teammate_id, (sa.identity_state <> 'provisional')
               ORDER BY sa.joiner_read_at ASC NULLS FIRST,
                        (sa.ts_actual_end IS NULL) DESC,
                        COALESCE(sa.last_bearer_at, sa.ts_start) DESC
             ) ASC,
             sa.joiner_read_at ASC NULLS FIRST,
             (sa.ts_actual_end IS NULL) DESC,
             COALESCE(sa.last_bearer_at, sa.ts_start) DESC
    LIMIT ${limit + 1}
  `)
  const all = [...rows]
  const capHit = all.length > limit ? limit : null
  const kept = capHit === null ? all : all.slice(0, limit)
  if (capHit !== null) {
    console.warn(
      `[azure-monitor-read] joinable-instance cap hit (${limit}); some instances skipped this tick. Raise NUXT_JOINER_INSTANCE_CAP or page the query.`,
    )
  }
  return { ids: kept.map((r) => r.id), capHit }
}

export const JOINER_SELECTION_CAP = 'joiner-selection-cap' satisfies ConditionKindName
const JOINER_SELECTION_CAP_KIND = 'read-path'

export interface JoinerSelectionCapResult {
  raised: number
  skippedExisting: number
  autoResolved: number
}

export async function recordJoinerSelectionCap(
  db: PostgresJsDatabase<typeof schema>,
  capHit: number | null,
  opts: { now?: Date } = {},
): Promise<JoinerSelectionCapResult> {
  const now = opts.now ?? new Date()

  if (capHit === null) {
    return { raised: 0, skippedExisting: 0, autoResolved: await clearCondition(db, JOINER_SELECTION_CAP, JOINER_SELECTION_CAP_KIND) }
  }
  const reported = await reportCondition(
    db,
    JOINER_SELECTION_CAP,
    { key: JOINER_SELECTION_CAP_KIND },
    {
      line: `Attribution joiner is capped at ${capHit} devices per run: the surplus is skipped`,
      worker: 'azure-monitor-read',
      cap: capHit,
      summary:
        `The scheduled selection matched more joinable devices than its per-run cap (${capHit}), so the surplus was not scanned on this run. ` +
        'Candidates are ordered confirmed before provisional, then by rank within their teammate, then least recently read first, so a device skipped on this run is among the first selected on the next: the surplus waits longer between reads rather than being dropped. Provisional devices are selected only on a run whose confirmed devices all fit under the cap.',
      hint:
        'Raise NUXT_JOINER_INSTANCE_CAP (default 500) above the joinable-device count and redeploy the reader; this clears itself on the first run whose selection fits. A run starts no device later than 80 s into its tick, so a larger cap does not lengthen the run; check devicesAttempted and oldestReadAgeMinutes in the run result for how far behind the reads are.',
      detectedAt: now.toISOString(),
    },
  )
  return { raised: reported.opened ? 1 : 0, skippedExisting: reported.opened ? 0 : 1, autoResolved: 0 }
}

export async function selectRecentJoinableSessionIds(
  db: PostgresJsDatabase<typeof schema>,
  opts: { windowHours?: number; activeMaxAgeHours?: number; liveBearerHours?: number; limit?: number } = {},
): Promise<string[]> {
  return (await selectJoinableInstances(db, opts)).ids
}

function interleaveProvisionalGroups(groups: ReadonlyArray<SessionRow[]>): () => SessionRow[] | undefined {
  const isProvisional = (g: SessionRow[]) => g[0]!.identity_state === 'provisional'
  const confirmed = groups.filter((g) => !isProvisional(g))
  const provisional = groups.filter(isProvisional)
  let c = 0
  let p = 0
  let taken = 0
  return () => {
    taken += 1
    const provisionalSlot = taken % JOINER_PROVISIONAL_EVERY === 0
    if ((provisionalSlot || c >= confirmed.length) && p < provisional.length) return provisional[p++]
    if (c < confirmed.length) return confirmed[c++]
    return undefined
  }
}

export async function runReadJoiner(
  db: PostgresJsDatabase<typeof schema>,
  reader: TelemetryReader,
  opts: JoinOptions = {},
): Promise<JoinResult> {
  const clock = opts.clock ?? Date.now
  const startedAtMs = opts.startedAtMs ?? clock()
  const now = opts.now ?? new Date()
  const todayUtc = now.toISOString().slice(0, 10)
  const sinceMs = opts.sinceMs ?? DEFAULT_WINDOW_MS
  const since = new Date(now.getTime() - sinceMs).toISOString()
  const explicitSessions = opts.sessionIds

  const sessions = await db.execute<SessionRow>(
    explicitSessions
      ? sql`
          SELECT instance_id::text AS instance_id,
                 teammate_id::text AS teammate_id,
                 region_id::text   AS region_id,
                 org_unit_id::text AS org_unit_id,
                 cost_owning_unit_id::text AS cost_owning_unit_id,
                 project_code_hash, tool, identity_state,
                 EXTRACT(EPOCH FROM (now() - joiner_read_at))::text AS read_age_s,
                 (EXTRACT(EPOCH FROM joiner_reread_from) * 1000)::bigint::text AS reread_from_ms
          FROM instance_attestation
          -- why(security): ids come from the caller, so every selection gate is re-applied here.
          WHERE ts_purged IS NULL
            AND attestation_state IN ('attested', 'unassigned')
            AND NOT EXISTS (
              SELECT 1 FROM teammate t
               WHERE t.id = instance_attestation.teammate_id
                 AND t.emit_revoked_at IS NOT NULL AND t.emit_revoked_at > instance_attestation.ts_start
            )
            AND instance_id IN (${sql.join(
              explicitSessions.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
        `
      : sql`
          SELECT instance_id::text AS instance_id,
                 teammate_id::text AS teammate_id,
                 region_id::text   AS region_id,
                 org_unit_id::text AS org_unit_id,
                 cost_owning_unit_id::text AS cost_owning_unit_id,
                 project_code_hash, tool, identity_state,
                 EXTRACT(EPOCH FROM (now() - joiner_read_at))::text AS read_age_s,
                 (EXTRACT(EPOCH FROM joiner_reread_from) * 1000)::bigint::text AS reread_from_ms
          FROM instance_attestation
          WHERE ts_purged IS NULL
            AND attestation_state IN ('attested', 'unassigned')
            AND NOT EXISTS (
              SELECT 1 FROM teammate t
               WHERE t.id = instance_attestation.teammate_id
                 AND t.emit_revoked_at IS NOT NULL AND t.emit_revoked_at > instance_attestation.ts_start
            )
            AND (ts_actual_end >= ${since}::timestamptz
                 OR (ts_actual_end IS NULL AND ts_start >= ${since}::timestamptz)
                 OR (ts_actual_end IS NULL AND last_bearer_at >= ${since}::timestamptz))
        `,
  )

  if (explicitSessions) {
    const position = new Map(explicitSessions.map((id, i) => [id, i] as const))
    sessions.sort(
      (a, b) => (position.get(a.instance_id) ?? Infinity) - (position.get(b.instance_id) ?? Infinity),
    )
  }

  const codexWorkspaces = new Map<string, string>()

  const lookbackDays = reader.appliedLookbackDays
  const watermarkBound =
    lookbackDays === undefined ? sql`` : sql`AND ts_event >= now() - make_interval(days => ${lookbackDays}::int)`
  const watermarks = new Map<string, Date>()
  if (sessions.length > 0) {
    const wmRows = await db.execute<{ instance_id: string; max_ts: string | null }>(sql`
      SELECT COALESCE(emitted_instance_id, instance_id)::text AS instance_id, MAX(ts_event)::text AS max_ts
      FROM attribution_record
      WHERE COALESCE(emitted_instance_id, instance_id) IN (${sql.join(
        [...new Set(sessions.map((s) => s.instance_id))].map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        ${watermarkBound}
      GROUP BY COALESCE(emitted_instance_id, instance_id)
    `)
    for (const r of wmRows) {
      if (r.max_ts) watermarks.set(r.instance_id, new Date(r.max_ts))
    }
  }

  const signalWatermarks = new Map<string, Date>()
  if (sessions.length > 0 && !opts.deepRescan && typeof reader.getSignalUsage === 'function') {
    const swRows = await db.execute<{ instance_id: string; max_ts: string | null }>(sql`
      SELECT instance_id::text AS instance_id, MAX(ts_event)::text AS max_ts
      FROM usage_signal_record
      WHERE instance_id IN (${sql.join(
        [...new Set(sessions.map((s) => s.instance_id))].map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        ${watermarkBound}
      GROUP BY instance_id
    `)
    for (const r of swRows) {
      if (r.max_ts) signalWatermarks.set(r.instance_id, new Date(r.max_ts))
    }
  }
  let signalRowsWritten = 0
  let signalErrors = 0

  const rateCardCache = new Map<string, RateCardWithLines[]>()
  const lifecyclePolicyFor = await loadLifecyclePolicyResolver(db)
  let written = 0
  let usageRowsFetched = 0
  let newEventsSeen = 0
  let skippedNoCard = 0
  let spilledUnauthorized = 0
  let spilledEnded = 0
  let recordsRepointed = 0
  let reportsRefused = 0
  let projectFallbackRetries = 0
  let errors = 0
  const costingRungs: CostingRungCounts = emptyCostingRungCounts()
  const parseCounters: ParseCounters = emptyParseCounters()
  const telemetryOnlyMicros = new Map<string, bigint>()
  const enterpriseAddressSets = new Map<string, Set<string>>()
  const autoOnByRegion = new Map<string, boolean>()
  const bindingHistories = new Map<string, BindingInterval[] | undefined>()
  const launchProjects = new Map<string, string | null>()
  const reportWhere = new Map<string, { fingerprint: string | null; launch: string | null }>()
  const reportFilled = new Set<string>()
  const activityVocabularies = new Map<string, ActivityVocabulary>()

  const processSession = async (session: SessionRow): Promise<void> => {
    const watermark = watermarks.get(session.instance_id)
    const rereadFrom = session.reread_from_ms ? new Date(Number(session.reread_from_ms)) : undefined
    const readFrom = watermark && rereadFrom && rereadFrom < watermark ? rereadFrom : watermark
    // why(invariant): Codex thread reports and backfills carry times older than the newest stored record, so they are read by when they arrived.
    const usage = !opts.deepRescan && !opts.window
      ? await reader.getSessionUsage(session.instance_id, readFrom, parseCounters, undefined, true)
      : await reader.getSessionUsage(session.instance_id, opts.deepRescan ? undefined : readFrom, parseCounters, opts.window)
    usageRowsFetched += usage.length
    newEventsSeen += countNewerThanWatermark(usage, watermark)
    if (usage.length === 0) return

    // why(invariant): an import carries days the live reader has already passed, so it must not move the device's re-read mark back; a failed import is retried by the person, and the unique key makes that safe.
    const marked = !opts.noRereadMark && countNewerThanWatermark(usage, watermark) > 0 ? await markForReread(session.instance_id, usage) : null
    const due = marked?.ms ?? session.reread_from_ms
    // why(invariant): a mark set by another read since this one started may cover records this one never fetched, so only an unchanged mark is cleared.
    const untouched = marked === null || marked.previousMs === session.reread_from_ms
    try {
      await writeSession(session, usage, due !== null && !opts.window)
    } catch (err) {
      // why(invariant): another read of this device may clear the mark it holds, before or after this failure, so a failed write sets it a millisecond further back, a value no read already running holds.
      if (!opts.noRereadMark && (due !== null || !opts.window)) await markForReread(session.instance_id, usage, 1)
      throw err
    }
    const reachedMs = lookbackDays === undefined ? 0 : now.getTime() - lookbackDays * 86_400_000
    if (due && untouched && !opts.window && Number(due) >= reachedMs) {
      await db.execute(sql`
        UPDATE instance_attestation SET joiner_reread_from = NULL
         WHERE instance_id = ${session.instance_id}::uuid
           AND (EXTRACT(EPOCH FROM joiner_reread_from) * 1000)::bigint = ${due}::bigint
      `)
    }
  }

  // why(invariant): records are written by project, not by time, so a write that stops part-way can leave the newest stored row past records never stored; the mark goes in first and stays unless every record was written.
  const markForReread = async (
    instanceId: string,
    usage: readonly UsageRecord[],
    backMs = 0,
  ): Promise<{ ms: string; previousMs: string | null } | null> => {
    const earliest = new Date(usage.reduce((min, u) => Math.min(min, new Date(u.tsEvent).getTime()), Infinity) - backMs).toISOString()
    const [row] = await db.execute<{ ms: string; previous_ms: string | null }>(sql`
      UPDATE instance_attestation AS a
         SET joiner_reread_from = LEAST(a.joiner_reread_from - ${backMs}::int * interval '1 millisecond', ${earliest}::timestamptz)
        FROM (SELECT instance_id, joiner_reread_from AS previous FROM instance_attestation
               WHERE instance_id = ${instanceId}::uuid FOR UPDATE) AS was
       WHERE a.instance_id = was.instance_id
      RETURNING (EXTRACT(EPOCH FROM a.joiner_reread_from) * 1000)::bigint::text AS ms,
                (EXTRACT(EPOCH FROM was.previous) * 1000)::bigint::text AS previous_ms
    `)
    return row ? { ms: row.ms, previousMs: row.previous_ms } : null
  }

  // why(invariant): a marked device is read again, so a tag still changing on the last attempt stops the write; with no mark (a recovery of older days) that attempt writes, or the rows would be left behind for good.
  const writeSession = async (session: SessionRow, usage: UsageRecord[], willReread: boolean): Promise<void> => {
    const fresh = await withoutKnownRequests(db, session, usage, now)
    if (fresh.length === 0) return
    for (const part of await splitBySessionReport(session, fresh)) {
      for (let attempt = 1; ; attempt++) {
        try {
          await attributeUsage(part.session, part.usage, part.emittedInstanceId, willReread || attempt < PROJECT_FALLBACK_ATTEMPTS)
          break
        } catch (err) {
          if (!(err instanceof ProjectFallbackMoved) || attempt >= PROJECT_FALLBACK_ATTEMPTS) throw err
          projectFallbackRetries += 1
        }
      }
    }
  }

  const splitBySessionReport = async (
    named: SessionRow,
    usage: UsageRecord[],
  ): Promise<UsagePart[]> => {
    const asNamed: UsagePart[] = [{ session: named, usage, emittedInstanceId: null }]
    if (named.tool !== 'claude-code') return asNamed
    const convs = [...new Set(usage.map((u) => u.claudeSessionId).filter((c): c is string => !!c))]
    if (convs.length === 0) return asNamed
    const reports = await db.execute<SessionRow & { claude_session_id: string }>(sql`
      SELECT r.claude_session_id,
             ia.instance_id::text AS instance_id,
             ia.teammate_id::text AS teammate_id,
             ia.region_id::text   AS region_id,
             ia.org_unit_id::text AS org_unit_id,
             ia.cost_owning_unit_id::text AS cost_owning_unit_id,
             ia.project_code_hash, ia.tool, ia.identity_state,
             NULL::text AS read_age_s,
             NULL::text AS reread_from_ms
      FROM session_instance_report r
      JOIN instance_attestation ia ON ia.instance_id = r.instance_id
      WHERE r.claude_session_id IN (${sql.join(convs.map((c) => sql`${c}`), sql`, `)})
        AND ia.ts_purged IS NULL
        AND ia.attestation_state IN ('attested', 'unassigned')
        AND NOT EXISTS (
          SELECT 1 FROM teammate t
           WHERE t.id = ia.teammate_id
             AND t.emit_revoked_at IS NOT NULL AND t.emit_revoked_at > ia.ts_start
        )
    `)
    if (reports.length === 0) return asNamed
    const byConv = new Map<string, SessionRow[]>()
    for (const r of reports) {
      const list = byConv.get(r.claude_session_id) ?? []
      list.push(r)
      byConv.set(r.claude_session_id, list)
    }
    const target = new Map<string, SessionRow>()
    for (const [conv, list] of byConv) {
      const own = list.filter((r) => r.teammate_id === named.teammate_id && r.tool === named.tool)
      const foreign = own.length !== list.length
      const only = own.length === 1 ? own[0]! : null
      if (only && only.instance_id !== named.instance_id) target.set(conv, only)
      if (foreign || own.length > 1) reportsRefused += 1
    }
    if (target.size === 0) return asNamed
    const stay: UsageRecord[] = []
    const moved = new Map<string, UsagePart>()
    for (const rec of usage) {
      const to = rec.claudeSessionId ? target.get(rec.claudeSessionId) : undefined
      if (!to) {
        stay.push(rec)
        continue
      }
      const part = moved.get(to.instance_id) ?? { session: to, usage: [], emittedInstanceId: named.instance_id }
      part.usage.push(rec)
      moved.set(to.instance_id, part)
      recordsRepointed += 1
    }
    return [...(stay.length > 0 ? [{ session: named, usage: stay, emittedInstanceId: null }] : []), ...moved.values()]
  }

  // why(invariant): placement steps 3 and 4 (spec order): the organisation's binding for the session's repository at the record's own time, then the launch claim; each only for work no tag and no .tokenscope answered, and only while the organisation switch is effective.
  const autoPlace = async (
    session: SessionRow,
    rec: UsageRecord,
  ): Promise<{ basis: AutoBasis; codeHash: string } | null> => {
    let fingerprint = isFingerprint(rec.repoFingerprint) ? rec.repoFingerprint : null
    let launch = rec.launchCodeHash ?? null
    if ((!fingerprint || !launch) && rec.claudeSessionId) {
      const k = `${session.instance_id}:${rec.claudeSessionId}`
      let where = reportWhere.get(k)
      if (!where) {
        const [r] = await db.execute<{ repo_fingerprint: string | null; launch_code_hash: string | null }>(sql`
          SELECT repo_fingerprint, launch_code_hash FROM session_instance_report
           WHERE claude_session_id = ${rec.claudeSessionId} AND instance_id = ${session.instance_id}::uuid`)
        where = {
          fingerprint: isFingerprint(r?.repo_fingerprint) ? r!.repo_fingerprint : null,
          launch: r?.launch_code_hash ?? null,
        }
        reportWhere.set(k, where)
      }
      fingerprint = fingerprint ?? where.fingerprint
      launch = launch ?? where.launch
    }
    if (fingerprint) {
      if (!bindingHistories.has(fingerprint)) {
        bindingHistories.set(fingerprint, (await loadBindingHistory(db, [fingerprint])).get(fingerprint))
      }
      const hit = bindingAt(bindingHistories.get(fingerprint), new Date(rec.tsEvent).getTime())
      if (hit) return { basis: 'repo-binding', codeHash: hit.codeHash }
    }
    if (launch) {
      if (!launchProjects.has(launch)) launchProjects.set(launch, await projectIdByCodeHash(db, launch))
      if (launchProjects.get(launch)) return { basis: 'launch', codeHash: launch }
    }
    return null
  }

  const attributeUsage = async (
    session: SessionRow,
    sent: UsageRecord[],
    emittedInstanceId: string | null,
    checkProjectFallback: boolean,
  ): Promise<void> => {
    const usage: FreshInputRecord[] = session.tool === WHOLE_PROMPT_INPUT_TOOL ? withFreshCopilotInput(sent) : sent
    const attemptRungs: CostingRungCounts = emptyCostingRungCounts()
    let attemptSkipped = 0
    let enterpriseAddresses = enterpriseAddressSets.get(session.teammate_id)
    if (!enterpriseAddresses) {
      enterpriseAddresses = await loadEnterpriseAddressSet(db, session.teammate_id)
      enterpriseAddressSets.set(session.teammate_id, enterpriseAddresses)
    }
    let vocabulary = activityVocabularies.get(session.region_id)
    if (!vocabulary && usage.some((u) => u.activity)) {
      vocabulary = await loadActivityVocabulary(db, session.region_id)
      activityVocabularies.set(session.region_id, vocabulary)
    }

    const autoOnHere = async (): Promise<boolean> => {
      let on = autoOnByRegion.get(session.region_id)
      if (on === undefined) {
        on = await autoClassificationOn(db, session.region_id, Math.floor(now.getTime() / 1000))
        autoOnByRegion.set(session.region_id, on)
      }
      return on
    }

    const answers = new Map<string, SessionAnswer>()
    const UNTAGGED_KEY = '__untagged__'
    const groups = new Map<string, FreshInputRecord[]>()
    const firstFingerprint = new Map<string, string>()
    const firstAt = new Map<string, number>()
    for (const rec of usage) {
      if (!rec.claudeSessionId || !isFingerprint(rec.repoFingerprint)) continue
      const at = new Date(rec.tsEvent).getTime()
      const seen = firstAt.get(rec.claudeSessionId)
      if (seen === undefined || at < seen) {
        firstAt.set(rec.claudeSessionId, at)
        firstFingerprint.set(rec.claudeSessionId, rec.repoFingerprint)
      }
    }
    for (const rec of usage) {
      let answer = NO_ANSWER
      if (rec.claudeSessionId) {
        let known = answers.get(rec.claudeSessionId)
        if (!known) {
          const [ca] = await db.execute<AnswerRow>(sql`
            SELECT ${SESSION_ANSWER_COLUMNS}
            FROM session_assignment ca
            LEFT JOIN project p ON p.id = ca.project_id
            WHERE ca.claude_session_id = ${rec.claudeSessionId}
              AND ca.teammate_id = ${session.teammate_id}::uuid
            LIMIT 1
          `)
          known = answerOf(ca)
          answers.set(rec.claudeSessionId, known)
        }
        answer = known
      }
      const codeHash = placementKey(answer, rec.projectCodeHash ?? null)
      // why(invariant): a Copilot session sends no session report, so the repository fingerprint on its usage is what lets Home group it by repository and offer to bind it; it fills the report under the same rules as a detection stretch (only while empty, never a second report for the session), only while placement is on, with the session's earliest fingerprint in this batch, and never for Claude Code, whose own report names the instance the joiner re-points to.
      const firstFp = rec.claudeSessionId ? firstFingerprint.get(rec.claudeSessionId) : undefined
      if (session.tool !== 'claude-code' && rec.claudeSessionId && firstFp && !reportFilled.has(`${session.instance_id}:${rec.claudeSessionId}`) && (await autoOnHere())) {
        reportFilled.add(`${session.instance_id}:${rec.claudeSessionId}`)
        await fillSessionRepo(db as never, session.teammate_id, session.instance_id, rec.claudeSessionId, firstFp)
        reportWhere.delete(`${session.instance_id}:${rec.claudeSessionId}`)
      }
      let key = codeHash ?? UNTAGGED_KEY
      if (key === UNTAGGED_KEY && (await autoOnHere())) {
        const placed = await autoPlace(session, rec)
        if (placed) key = autoKey(placed.basis, placed.codeHash)
      }
      const list = groups.get(key) ?? []
      list.push(rec)
      groups.set(key, list)
    }

    for (const [key, groupUsage] of groups) {
      let projectId: string | null = null
      let cou: string | null = null
      let spillAfterMs: number | null = null
      let unknownProject = false
      let unauthorizedProjectId: string | null = null
      let groupBasis: 'person-none' | 'dropped-by-gate' | 'accepted' | null = null
      let covered: { projectId: string; cou: string; days: ReadonlySet<string> } | null = null
      const auto = parseAutoKey(key)
      if (key === PERSON_NONE_KEY) {
        groupBasis = 'person-none'
      } else if (key !== UNTAGGED_KEY) {
        const lookupHash = auto ? auto.codeHash : key
        const [proj] = await db.execute<{
          id: string
          cost_owning_unit_id: string
          region_id: string
          end_ms: string | null
        }>(
          sql`SELECT id::text AS id, cost_owning_unit_id::text AS cost_owning_unit_id,
                     region_id::text AS region_id,
                     (EXTRACT(EPOCH FROM end_date) * 1000)::bigint::text AS end_ms
              FROM project WHERE code_hash = ${lookupHash} LIMIT 1`,
        )
        if (!proj) {
          unknownProject = true
        } else {
          const member = await db.execute<{ ok: number }>(
            sql`
              SELECT 1 AS ok FROM project_assignment
              WHERE project_id = ${proj.id}::uuid
                AND teammate_id = ${session.teammate_id}::uuid
                AND effective @> now()
              LIMIT 1
            `,
          )
          if (member.length === 0) {
            // why(invariant): a non-member's work in a bound repo or a launch claim stays waiting with no basis written, so nothing is recorded as a dropped tag the person never made.
            if (!auto) {
              unauthorizedProjectId = proj.id
              groupBasis = 'dropped-by-gate'
              const taggedDays = groupUsage
                .filter((r) => answers.get(r.claudeSessionId ?? '')?.tag === key)
                .map((r) => utcDayOf(r.tsEvent))
              const days = await coveredDaysFor(db, session.teammate_id, proj.id, session.tool, [...new Set(taggedDays)])
              if (days.size > 0) covered = { projectId: proj.id, cou: proj.cost_owning_unit_id, days }
            }
          } else {
            groupBasis = 'accepted'
            projectId = proj.id
            cou = proj.cost_owning_unit_id
          }
          if (proj.end_ms !== null) {
            const grace = lifecyclePolicyFor(proj.region_id).graceHours
            spillAfterMs = Number(proj.end_ms) + grace * 3_600_000
          }
        }
      }

      const isCopilot = session.tool === 'copilot-cli'
      const isCodex = session.tool === 'codex'
      const orgId = groupUsage.find((u) => u.organizationId)?.organizationId
      let fidelityTier = isCopilot || isCodex ? 'tier-2' : 'tier-1'
      let costBasis = isCopilot || isCodex ? 'telemetry-only' : 'estimated'
      if (!isCopilot && !isCodex && orgId) {
        const [orgRow] = await db.execute<{ mode: string }>(
          sql`SELECT reconciliation_mode AS mode FROM provider_org
              WHERE provider = 'anthropic' AND lower(external_org_id) = lower(${orgId}) LIMIT 1`,
        )
        if (!orgRow) {
          fidelityTier = 'tier-2'
          costBasis = 'telemetry-only'
          await auditFailSoft(db, {
            eventType: 'attribution-org-unclassified',
            actorTeammateId: session.teammate_id,
            actorSystem: 'read-joiner',
            subjectKind: 'session',
            subjectId: session.instance_id,
            payload: { organization_id: orgId, note: 'add this org to the provider_org registry' },
          })
        } else if (orgRow.mode === 'indicative') {
          fidelityTier = 'tier-2'
          costBasis = 'telemetry-only'
        }
      }

      const claudeSpanPlans = new Map<
        string,
        {
          plan: SpanCostPlan
          card: RateCardWithLines | null
          rowCards: Map<string, RateCardWithLines>
          estimates: Map<string, bigint>
          rows: SpanRow[]
          codexMoney?: CodexThreadMoney
        }
      >()
      if (!isCopilot) {
        const spanRecords = new Map<string, UsageRecord[]>()
        for (const rec of groupUsage) {
          const k = claudeSpanKey(rec)
          const list = spanRecords.get(k) ?? []
          list.push(rec)
          spanRecords.set(k, list)
        }
        for (const [spanKey, recs] of spanRecords) {
          const invalidInterval = isCodex && recs.some((r) =>
            r.querySource === CODEX_THREAD_QUERY_SOURCE && !codexPriorObservation(r),
          )
          const codexMoney = isCodex && !invalidInterval ? codexThreadMoney(recs) : undefined
          const pricingHeld = isCodex && recs.some((r) =>
            r.querySource === CODEX_THREAD_QUERY_SOURCE && r.codexPricingHeld,
          )
          if (invalidInterval || pricingHeld || codexMoney?.usdMicros !== undefined) {
            claudeSpanPlans.set(spanKey, {
              plan: planSpanCosting({ providerCostUsd: null, rows: [] }),
              card: null, rowCards: new Map(), estimates: new Map(), rows: [], codexMoney,
            })
            continue
          }
          let providerCostUsd: number | null = null
          for (const r of recs) {
            if (isCodex || r.lawCostUsd === undefined || !Number.isFinite(r.lawCostUsd)) continue
            providerCostUsd = providerCostUsd === null ? r.lawCostUsd : Math.max(providerCostUsd, r.lawCostUsd)
          }

          const eventDay = new Date(recs[0]!.tsEvent).toISOString().slice(0, 10)
          const cardKey = `${session.tool}|${session.region_id ?? ''}|${session.org_unit_id ?? ''}|${eventDay}`
          let chain = rateCardCache.get(cardKey)
          if (chain === undefined) {
            chain = await resolveRateCards(
              db,
              session.tool,
              recs[0]!.tsEvent,
              session.region_id ?? null,
              session.org_unit_id ?? null,
            )
            rateCardCache.set(cardKey, chain)
          }
          const card = chain[0] ?? null
          const rowCards = new Map<string, RateCardWithLines>()

          const rows = dedupeSpanRows(
            recs.map((r) => {
              const priced = isCodex && r.tokens === 0 ? null : priceFromChain(chain, r.tokenType, r.model, r.tokens + ONE_HOUR_WRITE_EXTRA * (r.cacheWrite1hTokens ?? 0))
              if (priced) rowCards.set(claudeRowKey(r), priced.card)
              return { key: claudeRowKey(r), tokenType: r.tokenType, rateCardMicros: priced?.micros ?? null }
            }),
          )
          const estimates = new Map<string, bigint>()
          for (const r of rows) {
            if (r.rateCardMicros !== null) estimates.set(r.key, r.rateCardMicros)
          }
          // why(provider): an incomplete Codex model price is unavailable, while its token usage can still be attributed.
          const completeCodexPrice = !isCodex || rows.every((row) => row.rateCardMicros !== null)
          const plan = planSpanCosting({ providerCostUsd, rows: completeCodexPrice ? rows : [] })
          if (!isCodex) tallySpanPlan(attemptRungs, plan)
          claudeSpanPlans.set(spanKey, { plan, card, rowCards, estimates, rows, codexMoney })
        }
      }

      const copilotPricedSpans = new Set<string>()
      const spanCarrier = new Map<string, string>()
      if (isCopilot) {
        for (const rec of groupUsage) {
          const spanKey = `${rec.tsEvent}:${rec.sourceRunId ?? ''}`
          const current = spanCarrier.get(spanKey)
          if (
            current === undefined ||
            tokenTypePriority(rec.tokenType) < tokenTypePriority(current)
          ) {
            spanCarrier.set(spanKey, rec.tokenType)
          }
        }
      }
      let groupEndedSpillNew = 0
      let groupDroppedRows = 0
      let groupNewRows = 0
      let auditsFlushed = false

      const writeUnits: FreshInputRecord[][] = []
      if (isCopilot) {
        for (const rec of groupUsage) writeUnits.push([rec])
      } else {
        const bySpan = new Map<string, UsageRecord[]>()
        for (const rec of groupUsage) {
          const k = claudeSpanKey(rec)
          const list = bySpan.get(k)
          if (list) list.push(rec)
          else bySpan.set(k, [rec])
        }
        for (const recs of bySpan.values()) {
          writeUnits.push(
            [...recs].sort((a, b) => {
              const ka = claudeRowKey(a)
              const kb = claudeRowKey(b)
              if (ka !== kb) return ka < kb ? -1 : 1
              if (a.tokens !== b.tokens) return a.tokens > b.tokens ? -1 : 1
              const ra = a.sourceRunId ?? ''
              const rb = b.sourceRunId ?? ''
              return ra < rb ? -1 : ra > rb ? 1 : 0
            }),
          )
        }
      }

      for (const unit of writeUnits) {
        const pending: {
          rec: UsageRecord
          values: typeof schemaImport.attributionRecord.$inferInsert
          spilled: boolean
        }[] = []
        for (const rec of unit) {
          if (!isCodex && rec.querySource === CODEX_THREAD_QUERY_SOURCE) continue
          let costUsd: string | null
          let creditQty: string | null = null
          let card: RateCardWithLines | null = null
          let providerPriced = false
          let rateCardRowUsd: string | null = null
          let reportedCodexSource: CodexCostSource | undefined
          let codexCreditMicros: number | undefined
          if (isCopilot) {
            const spanKey = `${rec.tsEvent}:${rec.sourceRunId ?? ''}`
            if (spanCarrier.get(spanKey) === rec.tokenType && !copilotPricedSpans.has(spanKey)) {
              costUsd = computeCopilotCost(rec.nanoAiu)
              if (costUsd === null) {
                attemptSkipped += 1
                continue
              }
              const [priced] = await db.execute<{ ok: number }>(sql`
                SELECT 1 AS ok FROM attribution_record
                WHERE instance_id = ${session.instance_id}::uuid
                  AND ts_event = ${rec.tsEvent}::timestamptz
                  AND COALESCE(source_run_id, '') = ${rec.sourceRunId ?? ''}
                  AND cost_usd > 0
                LIMIT 1
              `)
              if (priced) {
                costUsd = '0.000000'
                creditQty = '0.000000'
              } else {
                creditQty = computeCopilotCreditQty(rec.nanoAiu)
              }
              copilotPricedSpans.add(spanKey)
            } else {
              costUsd = '0.000000'
              creditQty = '0.000000'
            }
          } else {
            const entry = claudeSpanPlans.get(claudeSpanKey(rec))!
            const rowKey = claudeRowKey(rec)
            const money = entry.codexMoney
            let micros = entry.plan.costs.get(rowKey)
            if (money?.usdMicros !== undefined) {
              micros = money.carrier === rowKey ? BigInt(money.usdMicros) : 0n
              reportedCodexSource = money.source
            }
            if (money?.carrier === rowKey) codexCreditMicros = money.creditMicros
            if (isCodex && rec.tokens === 0 && micros === undefined && codexCreditMicros === undefined) continue
            if (micros === undefined && !isCodex) {
              attemptSkipped += 1
              continue
            }
            costUsd = micros === undefined ? '0.000000' : microsToUsd(micros)
            providerPriced = entry.plan.rung === 'provider'
            card = providerPriced || micros === undefined ? null : (entry.rowCards.get(claudeRowKey(rec)) ?? entry.card)
            if (providerPriced) {
              const est = entry.estimates.get(claudeRowKey(rec))
              if (est !== undefined) rateCardRowUsd = microsToUsd(est)
            }
          }

          const byCoverage =
            covered && answers.get(rec.claudeSessionId ?? '')?.tag === key && covered.days.has(utcDayOf(rec.tsEvent))
              ? covered
              : null
          let recProjectId = byCoverage?.projectId ?? projectId
          let recCou = byCoverage?.cou ?? cou
          const spilled = spillAfterMs !== null && new Date(rec.tsEvent).getTime() > spillAfterMs
          if (spilled) {
            recProjectId = null
            recCou = null
          }

          const recFidelityTier = rec.backfill ? 'tier-2' : fidelityTier
          const recCostBasis =
            rec.backfill || costBasis === 'telemetry-only'
              ? 'telemetry-only'
              : providerPriced
                ? 'provider-reported'
                : costBasis
          const metaObj: Record<string, unknown> = {}
          if (rec.backfill) metaObj.backfill = true
          if (rec.imported) metaObj.import = true
          if (rec.reportedInputTokens !== undefined) metaObj[REPORTED_INPUT_KEY] = rec.reportedInputTokens
          if (!isCodex && rec.lawCostUsd !== undefined) metaObj.law_cost_usd = rec.lawCostUsd
          if (rateCardRowUsd !== null) metaObj.rate_card_cost_usd = rateCardRowUsd
          if (isCodex && card === null && reportedCodexSource === undefined) metaObj.cost_availability = 'rate-unavailable'
          if (reportedCodexSource !== undefined) metaObj.codex_cost_source = reportedCodexSource
          if (codexCreditMicros !== undefined) metaObj.openai_credit_micros = codexCreditMicros
          if (isCodex && rec.querySource === CODEX_THREAD_QUERY_SOURCE) {
            const previous = codexPriorObservation(rec)
            if (previous) metaObj.codex_previous_observed_at = previous
            metaObj.codex_coverage = codexComparableDay(rec, previous) ? 'same-day' : 'uncertain'
          }
          const codexWorkspaceHash = isCodex && !rec.backfill ? rec.openaiWorkspaceHash : undefined
          if (codexWorkspaceHash) metaObj.openai_workspace_hash = codexWorkspaceHash
          const recMetadata = Object.keys(metaObj).length > 0 ? metaObj : null

          const activity = vocabulary ? matchActivityVocabulary(vocabulary, rec.activity) : null

          pending.push({
            rec,
            spilled,
            values: {
              instanceId: session.instance_id,
              emittedInstanceId,
              claudeSessionId: rec.claudeSessionId ?? null,
              teammateId: session.teammate_id,
              projectId: recProjectId,
              projectBasis: byCoverage
                ? spilled
                  ? null
                  : 'person-tag'
                : groupBasis === 'accepted'
                  ? spilled
                    ? null
                    : auto
                      ? auto.basis
                      : personOverrode(answers.get(rec.claudeSessionId ?? ''), rec.projectCodeHash)
                        ? 'person-tag'
                        : 'repo-claim'
                  : groupBasis,
              regionId: session.region_id,
              orgUnitId: session.org_unit_id,
              costOwningUnitId: recCou,
              tool: session.tool,
              model: rec.model,
              tokenType: rec.tokenType,
              tokens: BigInt(rec.tokens),
              costUsd,
              creditQty,
              rateCardId: card?.id ?? null,
              rateCardVersion: card?.version ?? null,
              fidelityTier: recFidelityTier,
              costBasis: recCostBasis,
              tsEvent: new Date(rec.tsEvent),
              sourceRunId: rec.sourceRunId,
              isFrozen: true,
              activity,
              querySource: rec.querySource ?? null,
              identityState: session.identity_state,
              emittingEmail: isCodex ? null : canonicaliseEmail(rec.emittingEmail) || null,
              emittingOrgId: isCodex ? null : rec.emittingOrgId ?? null,
              billingLane: isCodex
                ? rec.querySource === CODEX_THREAD_QUERY_SOURCE && !rec.backfill &&
                  rec.codexAccountClass === 'personal' && !rec.openaiWorkspaceHash
                  ? 'self-billed' : 'unknown'
                : classifyBillingLane(rec.emittingEmail, enterpriseAddresses),
              metadata: recMetadata,
            },
          })
        }

        if (pending.length === 0) continue

        const unitEntry = isCopilot ? undefined : claudeSpanPlans.get(claudeSpanKey(unit[0]!))
        const needsReconcile = unitEntry !== undefined && unitEntry.plan.rung === 'provider'

        const writePending = async (exec: JoinerExec) => {
          const tally = { rows: 0, spills: 0, dropped: 0, identityChanged: false }
          for (const p of pending) {
            const ins = await exec
              .insert(schemaImport.attributionRecord)
              .values(p.values)
              .onConflictDoNothing()
              .returning({ id: schemaImport.attributionRecord.id })
            if (ins.length > 0) {
              tally.rows += 1
              if (p.spilled) tally.spills += 1
              if (p.values.projectBasis === 'dropped-by-gate') tally.dropped += 1
              if (p.values.costBasis === 'telemetry-only' && p.values.costUsd) {
                const day = (p.values.tsEvent as Date).toISOString().slice(0, 10)
                const key = `${p.values.regionId}\0${day}`
                const rowMicros = usdToMicros(p.values.costUsd) ?? 0n
                telemetryOnlyMicros.set(key, (telemetryOnlyMicros.get(key) ?? 0n) + rowMicros)
              }
            } else if (await fillEmittingIdentity(exec, p.values)) {
              tally.identityChanged = true
            }
          }
          return tally
        }

        const hasConversation = pending.some((p) => p.values.claudeSessionId)
        const writeUnit = (lockTimeout: string) =>
          db.transaction(async (tx) => {
            // why(invariant): quarantine reads coverage while holding the conversation lock, before either path takes OpenAI day locks.
            if (hasConversation || isCodex) {
              await applyManualActivity(tx, session.teammate_id, pending, lockTimeout, isCodex)
            }
            const codexDays = new Set<string>()
            if (isCodex) {
              for (const { rec, values } of pending) {
                const observedDay = utcDayOf(rec.tsEvent)
                if (observedDay < todayUtc) codexDays.add(observedDay)
                const previous = codexPriorObservation(rec)?.slice(0, 10)
                if (previous && previous < todayUtc && previous < observedDay && values.billingLane !== 'self-billed') {
                  codexDays.add(previous)
                }
              }
            }
            if (codexDays.size) await lockOpenAiUsageDays(tx, [...codexDays])
            if (isCodex) {
              // why(invariant): resolve new evidence under the day lock so a provider pull that commits during the read is visible before inserting the ledger rows.
              if (pending.some(({ rec }) => !rec.backfill && rec.openaiWorkspaceHash && !codexWorkspaces.has(rec.openaiWorkspaceHash))) {
                const workspaces = await tx.execute<{ external_id: string; workspace_hash: string }>(sql`
                  SELECT external_id,
                    encode(digest('tokenscope:openai-workspace:' || lower(external_id), 'sha256'), 'hex') AS workspace_hash
                  FROM provider_enterprise WHERE provider = 'openai'
                `)
                for (const workspace of workspaces) codexWorkspaces.set(workspace.workspace_hash, workspace.external_id)
              }
              for (const { rec, values } of pending) {
                const workspace = !rec.backfill && codexComparableDay(rec) &&
                  rec.openaiWorkspaceHash && codexWorkspaces.get(rec.openaiWorkspaceHash)
                if (!workspace) continue
                values.emittingOrgId = workspace
                values.billingLane = 'provider-billed'
              }
            }
            if (hasConversation && checkProjectFallback) {
              await assertProjectFallbackCurrent(tx, session.teammate_id, pending, answers)
            }
            if (needsReconcile) {
              const booked = await readBookedSpan(tx, emittedInstanceId ?? session.instance_id, unit[0]!)
              const replanned = replanAgainstBooked(unitEntry!.plan, unitEntry!.rows, booked)
              for (const p of pending) {
                const micros = replanned.costs.get(claudeRowKey(p.rec))
                if (micros !== undefined) p.values.costUsd = microsToUsd(micros)
              }
            }
            const tally = await writePending(tx)
            if (codexDays.size && (tally.rows > 0 || tally.identityChanged)) {
              await refreshOpenAiRemainders(tx, [...codexDays], session.teammate_id)
            }
            return tally
          })

        const tally =
          pending.length === 1 && !needsReconcile && !hasConversation && !isCodex
            ?
              await writePending(db)
            : await writeUnit(TAG_LOCK_TIMEOUT)
                .catch((err: unknown) => {
                  if (pgErrorCode(err) !== '55P03') throw err
                  // why(invariant): never written without the lock: a set_work or tag committing meanwhile would leave these rows on the old answer.
                  consola.warn('[read-joiner] session tag lock busy; waiting for it again', {
                    instanceId: session.instance_id,
                  })
                  return writeUnit(TAG_LOCK_RETRY_TIMEOUT)
                })
                .catch(async (err: unknown) => {
                  if (err instanceof ProjectFallbackMoved) await flushGroupAudits()
                  throw err
                })
        written += tally.rows
        groupNewRows += tally.rows
        groupDroppedRows += tally.dropped
        groupEndedSpillNew += tally.spills
      }

      await flushGroupAudits()

      async function flushGroupAudits(): Promise<void> {
        if (auditsFlushed) return
        auditsFlushed = true
        if (groupNewRows > 0 && unknownProject) {
          await auditFailSoft(db, {
            eventType: 'attribution-unknown-project',
            actorTeammateId: session.teammate_id,
            actorSystem: 'read-joiner',
            subjectKind: 'session',
            subjectId: session.instance_id,
            payload: {
              project_code_hash: key,
              spans: groupNewRows,
              reason: 'emitted project.code_hash matches no registered project — left unallocated',
            },
          })
        }
        if (groupDroppedRows > 0 && unauthorizedProjectId) {
          spilledUnauthorized += groupDroppedRows
          await auditFailSoft(db, {
            eventType: 'attribution-spill-unauthorized',
            actorTeammateId: session.teammate_id,
            actorSystem: 'read-joiner',
            subjectKind: 'session',
            subjectId: session.instance_id,
            payload: {
              project_code_hash: key,
              project_id: unauthorizedProjectId,
              spans: groupDroppedRows,
              reason: 'teammate not assigned to tagged project — billed as unallocated (spill)',
            },
          })
        }

        const endedProjectId = projectId ?? covered?.projectId
        if (groupEndedSpillNew > 0 && endedProjectId) {
          spilledEnded += groupEndedSpillNew
          await auditFailSoft(db, {
            eventType: 'attribution-spill-ended',
            actorTeammateId: session.teammate_id,
            actorSystem: 'read-joiner',
            subjectKind: 'project',
            subjectId: endedProjectId,
            payload: {
              project_code_hash: key,
              project_id: endedProjectId,
              spans: groupEndedSpillNew,
              reason: 'project ended — events past end_date + grace spilled to unallocated (re-tag signal)',
            },
          })
          await notifyProjectEndedRetag(db, { teammateId: session.teammate_id, projectId: endedProjectId })
        }
      }
    }
    for (const k of Object.keys(attemptRungs) as (keyof CostingRungCounts)[]) costingRungs[k] += attemptRungs[k]
    skippedNoCard += attemptSkipped
  }

  const landSignals = async (session: SessionRow): Promise<void> => {
    if (typeof reader.getSignalUsage !== 'function') return
    const signals = await reader.getSignalUsage(
      session.instance_id,
      signalWatermarks.get(session.instance_id),
      parseCounters,
      opts.window,
    )
    if (signals.length === 0) return
    for (const sig of signals) {
      const ins = await db
        .insert(schemaImport.usageSignalRecord)
        .values({
          instanceId: session.instance_id,
          teammateId: session.teammate_id,
          tool: session.tool,
          signalName: sig.signalName,
          value: String(sig.value),
          tsEvent: new Date(sig.tsEvent),
          sourceRunId: sig.sourceRunId ?? null,
        })
        .onConflictDoNothing()
        .returning({ id: schemaImport.usageSignalRecord.id })
      if (ins.length > 0) signalRowsWritten += 1
    }
  }

  const teammateGroups = new Map<string, SessionRow[]>()
  for (const session of sessions) {
    const group = teammateGroups.get(session.teammate_id)
    if (group) group.push(session)
    else teammateGroups.set(session.teammate_id, [session])
  }
  const takeGroup = interleaveProvisionalGroups([...teammateGroups.values()])
  const attempted: string[] = []
  let deadlineHit = false
  let heapPeak = 0
  const lane = async (): Promise<void> => {
    for (let group = takeGroup(); group !== undefined; group = takeGroup()) {
      for (const session of group) {
        if (clock() - startedAtMs >= JOINER_DEADLINE_MS) {
          deadlineHit = true
          return
        }
        attempted.push(session.instance_id)
        try {
          await processSession(session)
        } catch (err) {
          errors += 1
          console.warn(
            `[azure-monitor-read] instance ${session.instance_id} failed; continuing with remaining sessions: ${describeError(err)}`,
          )
        }
        try {
          await landSignals(session)
        } catch (err) {
          signalErrors += 1
          console.warn(
            `[azure-monitor-read] signal landing failed for instance ${session.instance_id}; token attribution unaffected: ${describeError(err)}`,
          )
        }
        heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(JOINER_CONCURRENCY, teammateGroups.size) }, () => lane()))
  if (deadlineHit) {
    consola.warn(
      `[azure-monitor-read] deadline (${JOINER_DEADLINE_MS} ms) reached: started ${attempted.length} of ${sessions.length} selected device(s); the rest are read on a later run.`,
    )
  }

  let oldestReadAgeS: number | null = null
  let devicesNeverRead = 0
  for (const session of sessions) {
    if (session.read_age_s == null) {
      devicesNeverRead += 1
      continue
    }
    const age = Number(session.read_age_s)
    if (Number.isFinite(age)) oldestReadAgeS = oldestReadAgeS === null ? age : Math.max(oldestReadAgeS, age)
  }

  let rotationStampFailed = false
  if (opts.stampReadAt && attempted.length > 0) {
    try {
      await db.execute(sql`
        UPDATE instance_attestation
           SET joiner_read_at = now()
         WHERE instance_id IN (${sql.join(
           attempted.map((id) => sql`${id}::uuid`),
           sql`, `,
         )})
      `)
    } catch (e) {
      rotationStampFailed = true
      consola.error('[azure-monitor-read] joiner_read_at stamp failed; attribution is unaffected, the rotation did not advance', e)
    }
  }

  if (costingRungs.rateCard > 0) {
    consola.warn(
      `[azure-monitor-read] ${costingRungs.rateCard} span(s) had NO usable provider cost and fell back to the rate card ` +
        `(provider=${costingRungs.provider}, carrier=${costingRungs.carrier}, skipped=${costingRungs.skipped}). ` +
        'The rate card is a fallback, not a costing mechanism — check that the client is still emitting cost_usd.',
    )
  }
  if (costingRungs.carrier > 0) {
    consola.warn(
      `[azure-monitor-read] ${costingRungs.carrier} provider-costed span(s) could not be sliced by the rate card ` +
        '— the full cost landed on a single carrier row. Usually an unknown token type with no rate line.',
    )
  }

  let staleDismissals = { sessions: 0, unaccounted: 0, missingSnapshots: 0 }
  try {
    staleDismissals = await sweepStaleDismissals(db)
    if (staleDismissals.sessions > 0) {
      consola.info(
        `[azure-monitor-read] returned ${staleDismissals.sessions} dismissed conversation(s) to the needs-tagging queue — their spend outgrew the dismissal.`,
      )
    }
    if (staleDismissals.missingSnapshots > 0) {
      consola.warn(
        `[azure-monitor-read] ${staleDismissals.missingSnapshots} swept dismissal(s) carried no dismissed_cost_usd baseline — some writer set dismissed_at without it.`,
      )
    }
  } catch (e) {
    consola.error('[azure-monitor-read] stale-dismissal sweep failed; attribution is unaffected', e)
  }

  return {
    sessionsProcessed: sessions.length,
    attributionRowsWritten: written,
    usageRowsFetched,
    newEventsSeen,
    sourceCoverage: opts.sourceCoverage ?? null,
    staleDismissalsReturned: staleDismissals.sessions,
    spansSkippedNoRateCard: skippedNoCard,
    costingRungs,
    spansSpilledUnauthorized: spilledUnauthorized,
    sessionRecordsRepointed: recordsRepointed,
    sessionReportsRefused: reportsRefused,
    projectFallbackRetries,
    spansSpilledEnded: spilledEnded,
    errors,
    deepRescan: opts.deepRescan ?? false,
    signalRowsWritten,
    signalErrors,
    selectionCapHit: opts.selectionCapHit ?? null,
    lookbackDaysApplied: reader.appliedLookbackDays ?? null,
    scoped: opts.scoped ?? false,
    parseCounters,
    telemetryOnlySpend: [...telemetryOnlyMicros.entries()]
      .map(([key, micros]) => {
        const [regionId, day] = key.split('\0') as [string, string]
        return { regionId, day, totalUsd: microsToUsd(micros) }
      })
      .sort((a, b) =>
        a.regionId === b.regionId
          ? a.day < b.day
            ? -1
            : a.day > b.day
              ? 1
              : 0
          : a.regionId < b.regionId
            ? -1
            : 1,
      ),
    devicesSelected: sessions.length,
    devicesAttempted: attempted.length,
    deadlineHit,
    oldestReadAgeMinutes: oldestReadAgeS === null ? null : Math.floor(oldestReadAgeS / 60),
    devicesNeverRead,
    rotationStampFailed,
    heapUsedPeakMb: attempted.length > 0 ? Math.round(heapPeak / (1024 * 1024)) : null,
  }
}

// why(invariant): precedence is Business Unit, then region, then organisation (mig 0050); the newest version of each tier in force, narrowest first. The Business Unit is the one the session's unit sits under, the unit the device carried when the usage was read; rows already written are never re-priced, so a move changes the card only for usage read after it.
async function resolveRateCards(
  db: PostgresJsDatabase<typeof schema>,
  tool: string,
  eventTs: string,
  regionId: string | null,
  orgUnitId: string | null,
): Promise<RateCardWithLines[]> {
  const scopeKey = rateCardScopeKey(tool)
  if (!scopeKey) return []
  const rows = await db.execute<{ id: string; version: number; tier: number } & Partial<RateLine>>(
    sql`WITH chosen AS (
          SELECT DISTINCT ON (tier) id, version, tier
            FROM (SELECT id, version,
                         (CASE WHEN cou_id IS NOT NULL THEN 2 WHEN region_id IS NOT NULL THEN 1 ELSE 0 END) AS tier
                    FROM rate_card
                   WHERE scope_key = ${scopeKey}
                     AND retired_at IS NULL
                     AND effective @> ${eventTs}::timestamptz
                     AND ((cou_id IS NULL AND (region_id IS NULL OR region_id = ${regionId}::uuid))
                          OR cou_id = (SELECT c.cost_owning_unit_id FROM v_org_unit_cost_owner c
                                        WHERE c.org_unit_id = ${orgUnitId}::uuid))) c
           ORDER BY tier DESC, version DESC
        )
        SELECT ch.id::text AS id, ch.version, ch.tier,
               rl.unit, rl.unit_qty::text AS unit_qty, rl.unit_cost_usd::text AS unit_cost_usd, rl.model
          FROM chosen ch
          LEFT JOIN rate_line rl ON rl.rate_card_id = ch.id
         ORDER BY ch.tier DESC`,
  )
  const cards = new Map<string, RateCardWithLines>()
  for (const r of rows) {
    let c = cards.get(r.id)
    if (!c) {
      c = { id: r.id, version: Number(r.version), lines: [] }
      cards.set(r.id, c)
    }
    if (r.unit != null) c.lines.push({ unit: r.unit, unit_qty: r.unit_qty!, unit_cost_usd: r.unit_cost_usd!, model: r.model ?? null } as RateLine)
  }
  return [...cards.values()]
}

// why(invariant): the winning card prices a row when it has a rate for the row's token type; when it has none (an input-only region card, say), the next card down prices it, so a narrower card that leaves a token type out never drops that usage. The row records the card that priced it.
function priceFromChain(
  chain: readonly RateCardWithLines[],
  tokenType: string,
  model: string,
  tokens: number,
): { micros: bigint; card: RateCardWithLines } | null {
  for (const card of chain) {
    const micros = usdToMicros(computeCost(card, tokenType, model, tokens))
    if (micros !== null) return { micros, card }
  }
  return null
}

function computeCost(
  card: RateCardWithLines,
  tokenType: string,
  model: string,
  tokens: number,
): string | null {
  const candidates = card.lines.filter((l) => l.unit === tokenType)
  if (candidates.length === 0) return null
  const exact = candidates.find((l) => l.model === model)
  const line = exact ?? candidates.find((l) => l.model === null)
  if (!line) return null

  const unitQty = Number(line.unit_qty)
  const unitCost = Number(line.unit_cost_usd)
  if (!Number.isFinite(unitQty) || unitQty === 0) return null
  const cost = (tokens / unitQty) * unitCost
  return cost.toFixed(6)
}
