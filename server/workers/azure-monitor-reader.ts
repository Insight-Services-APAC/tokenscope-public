import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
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
import { sessionTagXactLock } from '../db/advisory-lock'
import { pgErrorCode } from '../db/pg-error'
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

type JoinerExec = Pick<PostgresJsDatabase<typeof schema>, 'execute' | 'insert'>

async function fillEmittingIdentity(
  exec: JoinerExec,
  values: typeof schemaImport.attributionRecord.$inferInsert,
): Promise<void> {
  const email = values.emittingEmail ?? null
  const orgId = values.emittingOrgId ?? null
  const lane = values.billingLane ?? 'unknown'
  if (email === null && orgId === null && lane === 'unknown') return
  await exec.execute(sql`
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
  `)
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

async function applyManualActivity(
  exec: JoinerExec,
  teammateId: string,
  pending: readonly { values: typeof schemaImport.attributionRecord.$inferInsert }[],
  lock: boolean,
): Promise<void> {
  const convs = [...new Set(pending.map((p) => p.values.claudeSessionId).filter((c): c is string => !!c))].sort()
  if (convs.length === 0) return
  if (lock) {
    await exec.execute(sql`SELECT set_config('lock_timeout', ${TAG_LOCK_TIMEOUT}, true)`)
    for (const c of convs) await exec.execute(sessionTagXactLock(c, teammateId))
    await exec.execute(sql`SET LOCAL lock_timeout TO DEFAULT`)
  }
  const rows = await exec.execute<{ csid: string; activity: string }>(sql`
    SELECT claude_session_id AS csid, activity FROM session_assignment
     WHERE teammate_id = ${teammateId}::uuid
       AND claude_session_id IN (${sql.join(convs.map((c) => sql`${c}`), sql`, `)})
       AND activity IS NOT NULL
  `)
  const manual = new Map<string, string>()
  for (const r of rows) manual.set(r.csid, r.activity)
  for (const p of pending) {
    const m = p.values.claudeSessionId ? manual.get(p.values.claudeSessionId) : undefined
    if (m !== undefined) p.values.activity = m
  }
}

const PERSON_NONE_KEY = '__person_none__'
const SESSION_SAYS_NO_PROJECT = sql`(ca.no_project OR ca.dismissed_at IS NOT NULL)`
function fallbackOf(row: { code_hash: string | null; none: boolean } | undefined): string | null {
  if (!row) return null
  return row.code_hash ?? (row.none ? PERSON_NONE_KEY : null)
}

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
  grouped: ReadonlyMap<string, string | null>,
): Promise<void> {
  const convs = [
    ...new Set(
      pending
        .filter((p) => !p.rec.projectCodeHash && p.values.claudeSessionId && grouped.has(p.values.claudeSessionId))
        .map((p) => p.values.claudeSessionId as string),
    ),
  ]
  if (convs.length === 0) return
  const rows = await exec.execute<{ csid: string; code_hash: string | null; none: boolean }>(sql`
    SELECT ca.claude_session_id AS csid, p.code_hash AS code_hash, ${SESSION_SAYS_NO_PROJECT} AS none
      FROM session_assignment ca
      LEFT JOIN project p ON p.id = ca.project_id
     WHERE ca.teammate_id = ${teammateId}::uuid
       AND ca.claude_session_id IN (${sql.join(convs.map((c) => sql`${c}`), sql`, `)})
  `)
  const now = new Map<string, string | null>()
  for (const r of rows) now.set(r.csid, fallbackOf(r))
  for (const c of convs) {
    if ((now.get(c) ?? null) !== (grouped.get(c) ?? null)) throw new ProjectFallbackMoved(c)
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
                 EXTRACT(EPOCH FROM (now() - joiner_read_at))::text AS read_age_s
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
                 EXTRACT(EPOCH FROM (now() - joiner_read_at))::text AS read_age_s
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

  const rateCardCache = new Map<string, RateCardWithLines | null>()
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
  const activityVocabularies = new Map<string, ActivityVocabulary>()

  const processSession = async (session: SessionRow): Promise<void> => {
    const watermark = watermarks.get(session.instance_id)
    const usage = await reader.getSessionUsage(
      session.instance_id,
      opts.deepRescan ? undefined : watermark,
      parseCounters,
      opts.window,
    )
    usageRowsFetched += usage.length
    newEventsSeen += countNewerThanWatermark(usage, watermark)
    if (usage.length === 0) return

    for (const part of await splitBySessionReport(session, usage)) {
      for (let attempt = 1; ; attempt++) {
        try {
          await attributeUsage(part.session, part.usage, part.emittedInstanceId, attempt < PROJECT_FALLBACK_ATTEMPTS)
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
             NULL::text AS read_age_s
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

  const attributeUsage = async (
    session: SessionRow,
    usage: UsageRecord[],
    emittedInstanceId: string | null,
    checkProjectFallback: boolean,
  ): Promise<void> => {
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

    const convProjectHashCache = new Map<string, string | null>()
    const UNTAGGED_KEY = '__untagged__'
    const groups = new Map<string, UsageRecord[]>()
    for (const rec of usage) {
      let codeHash = rec.projectCodeHash ?? null
      if (!codeHash && rec.claudeSessionId) {
        let resolved = convProjectHashCache.get(rec.claudeSessionId)
        if (resolved === undefined) {
          const [ca] = await db.execute<{ code_hash: string | null; none: boolean }>(sql`
            SELECT p.code_hash AS code_hash, ${SESSION_SAYS_NO_PROJECT} AS none
            FROM session_assignment ca
            LEFT JOIN project p ON p.id = ca.project_id
            WHERE ca.claude_session_id = ${rec.claudeSessionId}
              AND ca.teammate_id = ${session.teammate_id}::uuid
            LIMIT 1
          `)
          resolved = fallbackOf(ca)
          convProjectHashCache.set(rec.claudeSessionId, resolved)
        }
        codeHash = resolved
      }
      const key = codeHash ?? UNTAGGED_KEY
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
      if (key === PERSON_NONE_KEY) {
        groupBasis = 'person-none'
      } else if (key !== UNTAGGED_KEY) {
        const [proj] = await db.execute<{
          id: string
          cost_owning_unit_id: string
          region_id: string
          end_ms: string | null
        }>(
          sql`SELECT id::text AS id, cost_owning_unit_id::text AS cost_owning_unit_id,
                     region_id::text AS region_id,
                     (EXTRACT(EPOCH FROM end_date) * 1000)::bigint::text AS end_ms
              FROM project WHERE code_hash = ${key} LIMIT 1`,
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
            unauthorizedProjectId = proj.id
            groupBasis = 'dropped-by-gate'
          } else {
            groupBasis = 'accepted'
            projectId = proj.id
            cou = proj.cost_owning_unit_id
            if (proj.end_ms !== null) {
              const grace = lifecyclePolicyFor(proj.region_id).graceHours
              spillAfterMs = Number(proj.end_ms) + grace * 3_600_000
            }
          }
        }
      }

      const isCopilot = session.tool === 'copilot-cli'
      const orgId = groupUsage.find((u) => u.organizationId)?.organizationId
      let fidelityTier = isCopilot ? 'tier-2' : 'tier-1'
      let costBasis = isCopilot ? 'telemetry-only' : 'estimated'
      if (!isCopilot && orgId) {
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
          estimates: Map<string, bigint>
          rows: SpanRow[]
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
          let providerCostUsd: number | null = null
          for (const r of recs) {
            if (r.lawCostUsd === undefined || !Number.isFinite(r.lawCostUsd)) continue
            providerCostUsd = providerCostUsd === null ? r.lawCostUsd : Math.max(providerCostUsd, r.lawCostUsd)
          }

          const eventDay = new Date(recs[0]!.tsEvent).toISOString().slice(0, 10)
          const cardKey = `${session.tool}|${session.region_id ?? ''}|${eventDay}`
          let card = rateCardCache.get(cardKey)
          if (card === undefined) {
            card = await resolveRateCard(db, session.tool, recs[0]!.tsEvent, session.region_id ?? null)
            rateCardCache.set(cardKey, card)
          }

          const rows = dedupeSpanRows(
            recs.map((r) => ({
              key: claudeRowKey(r),
              tokenType: r.tokenType,
              rateCardMicros: card
                ? usdToMicros(computeCost(card, r.tokenType, r.model, r.tokens))
                : null,
            })),
          )
          const estimates = new Map<string, bigint>()
          for (const r of rows) {
            if (r.rateCardMicros !== null) estimates.set(r.key, r.rateCardMicros)
          }
          const plan = planSpanCosting({ providerCostUsd, rows })
          tallySpanPlan(attemptRungs, plan)
          claudeSpanPlans.set(spanKey, { plan, card, estimates, rows })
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
      let groupNewRows = 0
      let auditsFlushed = false

      const writeUnits: UsageRecord[][] = []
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
          let costUsd: string | null
          let creditQty: string | null = null
          let card: RateCardWithLines | null = null
          let providerPriced = false
          let rateCardRowUsd: string | null = null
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
            const micros = entry.plan.costs.get(claudeRowKey(rec))
            if (micros === undefined) {
              attemptSkipped += 1
              continue
            }
            costUsd = microsToUsd(micros)
            providerPriced = entry.plan.rung === 'provider'
            card = providerPriced ? null : entry.card
            if (providerPriced) {
              const est = entry.estimates.get(claudeRowKey(rec))
              if (est !== undefined) rateCardRowUsd = microsToUsd(est)
            }
          }

          let recProjectId = projectId
          let recCou = cou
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
          if (rec.lawCostUsd !== undefined) metaObj.law_cost_usd = rec.lawCostUsd
          if (rateCardRowUsd !== null) metaObj.rate_card_cost_usd = rateCardRowUsd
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
              projectBasis:
                groupBasis === 'accepted'
                  ? spilled
                    ? null
                    : rec.projectCodeHash
                      ? 'repo-claim'
                      : 'session-fallback'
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
              emittingEmail: canonicaliseEmail(rec.emittingEmail) || null,
              emittingOrgId: rec.emittingOrgId ?? null,
              billingLane: classifyBillingLane(rec.emittingEmail, enterpriseAddresses),
              metadata: recMetadata,
            },
          })
        }

        if (pending.length === 0) continue

        const unitEntry = isCopilot ? undefined : claudeSpanPlans.get(claudeSpanKey(unit[0]!))
        const needsReconcile = unitEntry !== undefined && unitEntry.plan.rung === 'provider'

        const writePending = async (exec: JoinerExec) => {
          const tally = { rows: 0, spills: 0 }
          for (const p of pending) {
            const ins = await exec
              .insert(schemaImport.attributionRecord)
              .values(p.values)
              .onConflictDoNothing()
              .returning({ id: schemaImport.attributionRecord.id })
            if (ins.length > 0) {
              tally.rows += 1
              if (p.spilled) tally.spills += 1
              if (p.values.costBasis === 'telemetry-only' && p.values.costUsd) {
                const day = (p.values.tsEvent as Date).toISOString().slice(0, 10)
                const key = `${p.values.regionId}\0${day}`
                const rowMicros = usdToMicros(p.values.costUsd) ?? 0n
                telemetryOnlyMicros.set(key, (telemetryOnlyMicros.get(key) ?? 0n) + rowMicros)
              }
            } else {
              await fillEmittingIdentity(exec, p.values)
            }
          }
          return tally
        }

        const hasConversation = pending.some((p) => p.values.claudeSessionId)
        const writeUnit = (lockTags: boolean) =>
          db.transaction(async (tx) => {
            if (hasConversation) await applyManualActivity(tx, session.teammate_id, pending, lockTags)
            if (hasConversation && lockTags && checkProjectFallback) {
              await assertProjectFallbackCurrent(tx, session.teammate_id, pending, convProjectHashCache)
            }
            if (needsReconcile) {
              const booked = await readBookedSpan(tx, emittedInstanceId ?? session.instance_id, unit[0]!)
              const replanned = replanAgainstBooked(unitEntry!.plan, unitEntry!.rows, booked)
              for (const p of pending) {
                const micros = replanned.costs.get(claudeRowKey(p.rec))
                if (micros !== undefined) p.values.costUsd = microsToUsd(micros)
              }
            }
            return writePending(tx)
          })

        const tally =
          pending.length === 1 && !needsReconcile && !hasConversation
            ?
              await writePending(db)
            : await writeUnit(true).catch(async (err: unknown) => {
                if (err instanceof ProjectFallbackMoved) await flushGroupAudits()
                if (pgErrorCode(err) !== '55P03') throw err
                consola.warn('[read-joiner] session tag lock timed out; writing without it', {
                  instanceId: session.instance_id,
                })
                return writeUnit(false)
              })
        written += tally.rows
        groupNewRows += tally.rows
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
        if (groupNewRows > 0 && unauthorizedProjectId) {
          spilledUnauthorized += groupNewRows
          await auditFailSoft(db, {
            eventType: 'attribution-spill-unauthorized',
            actorTeammateId: session.teammate_id,
            actorSystem: 'read-joiner',
            subjectKind: 'session',
            subjectId: session.instance_id,
            payload: {
              project_code_hash: key,
              project_id: unauthorizedProjectId,
              spans: groupNewRows,
              reason: 'teammate not assigned to tagged project — billed as unallocated (spill)',
            },
          })
        }

        if (groupEndedSpillNew > 0 && projectId) {
          spilledEnded += groupEndedSpillNew
          await auditFailSoft(db, {
            eventType: 'attribution-spill-ended',
            actorTeammateId: session.teammate_id,
            actorSystem: 'read-joiner',
            subjectKind: 'project',
            subjectId: projectId,
            payload: {
              project_code_hash: key,
              project_id: projectId,
              spans: groupEndedSpillNew,
              reason: 'project ended — events past end_date + grace spilled to unallocated (re-tag signal)',
            },
          })
          await notifyProjectEndedRetag(db, { teammateId: session.teammate_id, projectId })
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

async function resolveRateCard(
  db: PostgresJsDatabase<typeof schema>,
  tool: string,
  eventTs: string,
  regionId: string | null,
): Promise<RateCardWithLines | null> {
  const provider =
    tool === 'claude-code' ? 'anthropic' : tool === 'copilot-cli' ? 'github' : null
  if (!provider) return null
  const scopeKey = `${provider}:${tool}`
  const cards = await db.execute<{ id: string; version: number }>(
    sql`SELECT id::text AS id, version FROM rate_card
        WHERE scope_key = ${scopeKey}
          AND retired_at IS NULL
          AND effective @> ${eventTs}::timestamptz
          AND (region_id IS NULL OR region_id = ${regionId}::uuid)
          AND cou_id IS NULL
        ORDER BY (region_id IS NOT NULL) DESC, version DESC
        LIMIT 1`,
  )
  const card = cards[0]
  if (!card) return null
  const lines = await db.execute<RateLine>(
    sql`SELECT unit, unit_qty::text AS unit_qty, unit_cost_usd::text AS unit_cost_usd, model
        FROM rate_line WHERE rate_card_id = ${card.id}::uuid`,
  )
  return { id: card.id, version: card.version, lines }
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
