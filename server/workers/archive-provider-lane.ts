import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import { DEFAULT_PROVIDER_RETENTION_MONTHS, providerRetentionMonths } from '../usage/provider-retention'
import {
  PROVIDER_LANE_READERS,
  describeMismatch,
  nextMonthStart,
  type LaneReader,
  type ReaderMismatch,
} from '../usage/provider-lane-readers'
import { canon, comparePersonDays, DEFAULT_SAMPLE, type SampleNote, type SampleSize, type BelowFloor, type LaneProbe, type ProbeCell, type ProbeDb, type ProbeOutput } from '../usage/provider-lane-probes'

type Db = PostgresJsDatabase<typeof schema>

export { DEFAULT_PROVIDER_RETENTION_MONTHS }

export const MAX_MONTHS_PER_RUN = 3

export const MAX_CHECKS_PER_RUN_WHEN_OFF = 3

const CHECK_STATEMENT_CAP_MS = 120_000
const LOCKED_STATEMENT_CAP_MS = 30_000
const ROLLUP_LOCK_WAIT = '10s'
const LANE_LOCK_WAIT = '5s'

export type ArchiveProviderLaneRefusal = 'disabled' | 'retention-too-short'

export interface MonthVerdict {
  month: string
  ready: boolean
  reason: string | null
  mismatch: ReaderMismatch | null
}

export interface ArchiveProviderLaneResult {
  enabled: boolean
  retentionMonths: number
  refused: ArchiveProviderLaneRefusal | null
  eligible: string[]
  verdicts: MonthVerdict[]
  archived: string[]
  skipped: { month: string; reason: string }[]
  archivedThrough: string | null
  note: string | null
}

export async function runArchiveProviderLane(
  db: Db,
  opts: {
    enabled?: boolean
    retentionMonths?: number
    maxMonths?: number
    maxChecksWhenOff?: number
    deadline?: number
    readers?: readonly LaneReader[]
  } = {},
): Promise<ArchiveProviderLaneResult> {
  const enabled = opts.enabled ?? process.env.PROVIDER_LANE_ARCHIVE_ENABLED === 'true'
  const months = opts.retentionMonths !== undefined ? Math.trunc(opts.retentionMonths) : providerRetentionMonths()

  const archivedThrough = await readFloor(db)
  const eligible = await eligibleMonths(db, months, archivedThrough)
  const result: ArchiveProviderLaneResult = {
    enabled,
    retentionMonths: months,
    refused: null,
    eligible,
    verdicts: [],
    archived: [],
    skipped: [],
    archivedThrough,
    note: null,
  }
  if (months < 12) return { ...result, refused: 'retention-too-short' }
  if (!enabled) result.refused = 'disabled'

  const readers = opts.readers ?? PROVIDER_LANE_READERS
  const maxMonths = opts.maxMonths ?? MAX_MONTHS_PER_RUN
  const maxChecks = opts.maxChecksWhenOff ?? MAX_CHECKS_PER_RUN_WHEN_OFF
  const order = enabled ? eligible : await oldestVerdictFirst(db, eligible)
  for (const month of order) {
    if (enabled && result.archived.length >= maxMonths) break
    if (!enabled && result.verdicts.length >= maxChecks) break
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      if (enabled) result.skipped.push({ month, reason: 'the run budget ran out before this month' })
      break
    }
    const outcome = await retireOrCheck(db, month, { enabled, deadline: opts.deadline, readers })
    result.verdicts.push(outcome.verdict)
    if (outcome.retired) {
      result.archived.push(month)
      continue
    }
    if (outcome.verdict.ready) continue
    if (result.skipped.length === 0) result.skipped.push({ month, reason: outcome.verdict.reason ?? 'not retired' })
    if (enabled) break
  }
  result.archivedThrough = await readFloor(db)
  const first = result.skipped[0]
  if (first) {
    // why(invariant): a refused month keeps a whole month of lane rows; the run's result (shown on the admin Workers page) and the log both say which month and why, so a stuck month is seen the same day.
    result.note = `Not retired: ${first.month.slice(0, 7)}: ${first.reason}`
    consola.warn(`[archive-provider-lane] ${result.note}`)
  }
  return result
}

async function readFloor(db: Pick<Db, 'execute'>): Promise<string | null> {
  const [row] = [
    ...(await db.execute<{ archived_through: string | null }>(sql`
      SELECT archived_through::text AS archived_through FROM provider_usage_archive_state WHERE id = 'singleton'`)),
  ]
  return row?.archived_through ?? null
}

async function oldestVerdictFirst(db: Pick<Db, 'execute'>, months: string[]): Promise<string[]> {
  if (months.length === 0) return months
  const rows = [
    ...(await db.execute<{ month: string; checked_at: string }>(sql`
      SELECT month::text AS month, checked_at::text AS checked_at FROM provider_lane_month_check`)),
  ]
  const at = new Map(rows.map((r) => [r.month, r.checked_at]))
  return [...months].sort((a, b) => {
    const x = at.get(a)
    const y = at.get(b)
    if (x === undefined && y === undefined) return a.localeCompare(b)
    if (x === undefined) return -1
    if (y === undefined) return 1
    return x.localeCompare(y) || a.localeCompare(b)
  })
}

export async function eligibleMonths(db: Pick<Db, 'execute'>, months: number, floor: string | null): Promise<string[]> {
  const cutoff = sql`(date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => ${months}::int))::date`
  const leaves = await db.execute<{ month: string }>(sql`
    SELECT to_char(to_date(substring(c.relname from '([0-9]{4}_[0-9]{2})$'), 'YYYY_MM'), 'YYYY-MM-DD') AS month
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = 'provider_usage_fact'
       AND c.relname ~ '^provider_usage_fact_[0-9]{4}_[0-9]{2}$'
       AND to_date(substring(c.relname from '([0-9]{4}_[0-9]{2})$'), 'YYYY_MM') < ${cutoff}`)
  const stray = await db.execute<{ month: string }>(sql`
    SELECT DISTINCT to_char(date_trunc('month', f.date), 'YYYY-MM-DD') AS month
      FROM provider_usage_fact_default f
     WHERE f.date < ${cutoff}`)
  const all = new Set<string>([...leaves, ...stray].map((r) => r.month))
  return [...all].filter((m) => floor === null || nextMonthStart(m) > floor).sort()
}

type Tx = Pick<Db, 'execute'>

class BudgetExhausted extends Error {}

class Refusal extends Error {
  constructor(
    readonly reason: string,
    readonly mismatch: ReaderMismatch | null,
  ) {
    super(reason)
  }
}

export interface RetirementProof {
  readers: string[]
  cells: number
  laneRows: number
  laneCostUsd: string
  sample: SampleNote[]
}

export type MonthProof =
  | { ok: true; retired: boolean; proof: RetirementProof }
  | { ok: false; reason: string; mismatch: ReaderMismatch | null }

class DryRunPassed extends Error {
  constructor(readonly proof: RetirementProof) {
    super('dry run')
  }
}

interface PlanEntry {
  probe: LaneProbe
  readers: LaneReader[]
  floor: BelowFloor | null
}

// why(invariant): one entry per distinct probe function, so a probe several readers share runs once per phase and a refusal names the first reader that lists it.
export function planProbes(readers: readonly LaneReader[]): PlanEntry[] {
  const plan = new Map<LaneProbe, PlanEntry>()
  const add = (probe: LaneProbe, reader: LaneReader, floor: BelowFloor | null) => {
    const hit = plan.get(probe)
    if (hit) hit.readers.push(reader)
    else plan.set(probe, { probe, readers: [reader], floor })
  }
  for (const r of readers) {
    for (const p of r.proof === 'probed' ? (r.probes ?? []) : []) add(p, r, null)
    if (r.proof === 'stops-at-floor' && r.floorProbe) add(r.floorProbe.probe, r, r.floorProbe.check)
  }
  return [...plan.values()]
}

// why(invariant): a probe statement may run only as long as the run budget has left, so a query begun late in the budget cannot outlive the dispatch client or hold the commit path's locks past it; the cap is lowered before any statement that would pass the deadline.
function guarded(tx: Tx, deadline: number | undefined): { db: ProbeDb; arm: () => Promise<void> } {
  let applied = 0
  const setCap = async (ms: number) => {
    applied = ms
    await tx.execute(sql`SELECT set_config('statement_timeout', ${String(ms)}, true)`)
  }
  const arm = async () => {
    const left = deadline === undefined ? CHECK_STATEMENT_CAP_MS : Math.min(CHECK_STATEMENT_CAP_MS, deadline - Date.now())
    if (left < 1000) throw new BudgetExhausted('the run budget ran out')
    await setCap(Math.floor(left))
  }
  const db = new Proxy(tx as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown
      if (prop === 'execute') {
        return async (...args: unknown[]) => {
          if (deadline !== undefined) {
            const left = deadline - Date.now()
            if (left < 1000) throw new BudgetExhausted('the run budget ran out')
            if (left < applied) await setCap(Math.floor(left))
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  }) as ProbeDb
  return { db, arm }
}

export function firstDifference(reader: LaneReader, before: ProbeOutput, after: ProbeOutput): ReaderMismatch | null {
  // why(invariant): a Map keeps only the last cell of a repeated identity, so a repeat is refused rather than let one cell stand in for another.
  const at = (o: ProbeOutput) => {
    const m = new Map<string, ProbeCell>()
    for (const c of o.cells) {
      const key = `${c.unit}\u0000${c.day}\u0000${c.cell}`
      if (m.has(key)) throw new Error(`${reader.label}: two probe cells share the identity ${key.replaceAll('\u0000', '|')}`)
      m.set(key, c)
    }
    return m
  }
  const a = at(before)
  const b = at(after)
  let worst: { cell: ProbeCell; delta: number } | null = null
  let differing = 0
  const first: string[] = []
  // why(invariant): a refusal that names only the largest cell cannot say where a later failure is, so it also lists the first five cells with their before and after figures.
  const show = (c: ProbeCell | undefined) => {
    if (!c) return 'absent'
    const text = canon(c.data ?? null)
    return `${c.usd ?? 'n/a'} ${text.length > 100 ? `${text.slice(0, 100)}…` : text}`
  }
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(key)
    const y = b.get(key)
    if (x && y && x.digest === y.digest) continue
    differing += 1
    if (first.length < 5) first.push(`${key.replaceAll('\u0000', '|')}: ${show(x)} -> ${show(y)}`)
    const cell = (x ?? y)!
    const delta = (y?.usd ?? 0) - (x?.usd ?? 0)
    if (!worst || Math.abs(delta) > Math.abs(worst.delta)) worst = { cell, delta }
  }
  if (!worst) return null
  return {
    reader: reader.id,
    label: reader.label,
    unit: worst.cell.unit,
    day: worst.cell.day,
    usd: String(worst.delta),
    tokens: '0',
    cells: differing,
    first,
  }
}

async function unitName(tx: Tx, unit: string): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(unit)) return unit
  const [row] = [...(await tx.execute<{ name: string }>(sql`SELECT display_name AS name FROM org_unit WHERE id = ${unit}::uuid`))]
  return row?.name ?? unit
}

// why(invariant): lock order is the order the writers take theirs: source tables, then the rollup and its refresh queue, then the unit-usage queue, aggregate and placement, then the billed queue, placement and aggregate; the dirty-queue triggers always run source then queue, so no writer can wait on a table this transaction holds while holding one it needs.
export const RETIREMENT_LOCK_ORDER: readonly string[] = [
  'actual_spend',
  'attribution_record',
  'reconciliation_record',
  'copilot_pool_bill',
  'copilot_overage_allocation',
  'm365_funding_month',
  'm365_person_day',
  'm365_session',
  'm365_detail_fetch',
  'session_quarantine',
  'm365_price',
  'preview_feature_setting',
  'session_assignment',
  'project',
  'usage_effective',
  'unaccounted_usage',
  'unaccounted_usage_model',
  'usage_rollup_daily',
  'usage_rollup_refresh',
  'usage_unit_dirty',
  'usage_unit_daily',
  'usage_unit_placement',
  'billed_unit_dirty',
  'billed_unit_placement',
  'billed_unit_daily',
]

async function stmt<T extends Record<string, unknown>>(tx: Tx, deadline: number | undefined, capMs: number, query: SQL): Promise<T[]> {
  const left = deadline === undefined ? capMs : Math.min(capMs, deadline - Date.now())
  if (left < 1000) throw new BudgetExhausted('the run budget ran out')
  await tx.execute(sql`SELECT set_config('statement_timeout', ${String(Math.floor(left))}, true)`)
  return [...(await tx.execute(query))] as T[]
}

// why(invariant): moving the floor to the end of a month also moves every earlier month onto its floor path, so each month from the floor (or, with none, the first month with any history) up to the one retired is probed; a month with no provider partition is still proven, and the delete takes every lane row below the new floor.
export async function coveredMonths(tx: Tx, month: string): Promise<string[]> {
  const [row] = [
    ...(await tx.execute<{ floor: string | null; first: string | null }>(sql`
      SELECT (SELECT archived_through::text FROM provider_usage_archive_state WHERE id = 'singleton') AS floor,
             LEAST((SELECT min(date) FROM provider_usage_fact),
                   (SELECT min(day) FROM usage_rollup_daily),
                   (SELECT min(day) FROM unaccounted_usage),
                   (SELECT min(day) FROM m365_person_day),
                   (SELECT min(date) FROM actual_spend),
                   (SELECT min(period_date) FROM reconciliation_record),
                   (SELECT min((ts_event AT TIME ZONE 'UTC')::date) FROM attribution_record),
                   (SELECT min((first_at AT TIME ZONE 'UTC')::date) FROM m365_session),
                   (SELECT min(month) FROM copilot_pool_bill))::text AS first`)),
  ]
  const from = row?.floor ?? row?.first ?? null
  const start = from === null ? month : `${from.slice(0, 7)}-01`
  const out: string[] = []
  for (let m = start < month ? start : month; m <= month; m = nextMonthStart(m)) out.push(m)
  return out
}

async function refuseOnPersonDays(db: ProbeDb, from: string, end: string): Promise<void> {
  const person = await comparePersonDays(db, from, end)
  if (!person) return
  const named = {
    reader: 'person-day-data',
    label: 'The person and day comparison of the live view with the usage rollup',
    unit: person.teammateId,
    day: person.day,
    usd: String(Number(person.floorUsd) - Number(person.liveUsd)),
    tokens: '0',
    cells: person.cells,
  }
  throw new Refusal(describeMismatch(named), named)
}

// why(invariant): the proof is the transaction: every listed probe runs, the month's lane rows go and the floor moves, every probe runs again against the same state, and the transaction commits only when each answer is identical (or, for a reader that stops at the floor, is the stated note with no split); anything else rolls back.
export async function proveMonth(
  db: Db,
  month: string,
  opts: { commit: boolean; deadline?: number; readers?: readonly LaneReader[]; sample?: SampleSize },
): Promise<MonthProof> {
  const { deadline } = opts
  const readers = opts.readers ?? PROVIDER_LANE_READERS
  const plan = planProbes(readers)
  const end = nextMonthStart(month)
  try {
    return await db.transaction(
      async (tx): Promise<MonthProof> => {
        if (opts.commit) {
          await tx.execute(sql`SELECT set_config('lock_timeout', ${ROLLUP_LOCK_WAIT}, true)`)
          await stmt(tx, deadline, LOCKED_STATEMENT_CAP_MS, sql`SELECT 1 FROM provider_usage_archive_state WHERE id = 'singleton' FOR UPDATE`)
          await stmt(
            tx,
            deadline,
            LOCKED_STATEMENT_CAP_MS,
            sql`LOCK TABLE ${sql.raw(RETIREMENT_LOCK_ORDER.join(', '))} IN SHARE MODE`,
          )
          await tx.execute(sql`SELECT set_config('lock_timeout', ${LANE_LOCK_WAIT}, true)`)
          await stmt(tx, deadline, LOCKED_STATEMENT_CAP_MS, sql`LOCK TABLE provider_usage_fact IN SHARE MODE`)
        }
        const guard = guarded(tx, deadline)
        const g = guard.db
        const [lane] = await stmt<{ rows: string; cost: string }>(
          tx,
          deadline,
          CHECK_STATEMENT_CAP_MS,
          sql`SELECT count(*)::text AS rows, COALESCE(sum(cost_usd), 0)::text AS cost
                FROM provider_usage_fact WHERE date >= ${month}::date AND date < ${end}::date`,
        )
        await guard.arm()
        const covered = await coveredMonths(g, month)
        const [floorRow] = await stmt<{ floor: string | null }>(
          tx,
          deadline,
          LOCKED_STATEMENT_CAP_MS,
          sql`SELECT archived_through::text AS floor FROM provider_usage_archive_state WHERE id = 'singleton'`,
        )
        const from = floorRow?.floor ?? covered[0]!
        const before = new Map<string, ProbeOutput>()
        const sample = new Map<string, SampleNote>()
        for (const [i, e] of plan.entries()) {
          for (const m of covered) {
            await guard.arm()
            const out = await e.probe(g, m, undefined, opts.sample ?? DEFAULT_SAMPLE)
            before.set(`${i}|${m}`, out)
            for (const n of out.samples ?? []) sample.set(`${n.kind}|${m}`, { ...n, month: m })
          }
        }

        await guard.arm()
        await refuseOnPersonDays(g, from, end)

        await stmt(tx, deadline, LOCKED_STATEMENT_CAP_MS, sql`DELETE FROM provider_usage_fact WHERE date >= ${from}::date AND date < ${end}::date`)
        await stmt(
          tx,
          deadline,
          LOCKED_STATEMENT_CAP_MS,
          sql`UPDATE provider_usage_archive_state
                 SET archived_through = GREATEST(COALESCE(archived_through, '-infinity'::date), ${end}::date), updated_at = now()
               WHERE id = 'singleton'`,
        )

        // why(invariant): the person and day comparison runs again after the delete, so a person whose live-view money depended on the lane refuses the month instead of dropping out silently.
        await guard.arm()
        await refuseOnPersonDays(g, from, end)

        let cells = 0
        for (const [i, e] of plan.entries()) {
          for (const m of covered) {
            await guard.arm()
            const pre = before.get(`${i}|${m}`)!
            const post = await e.probe(g, m, pre.keys, opts.sample ?? DEFAULT_SAMPLE)
            cells += post.cells.length
            const first = e.readers[0]!
            if (e.floor) {
              const why = e.floor(post)
              if (why) throw new Refusal(`${first.label}: ${why}`, null)
              continue
            }
            const diff = firstDifference(first, pre, post)
            if (diff) {
              await guard.arm()
              const named = { ...diff, unit: await unitName(g, diff.unit) }
              throw new Refusal(describeMismatch(named), named)
            }
          }
        }
        const proof: RetirementProof = {
          readers: [...new Set(plan.flatMap((e) => e.readers.map((r) => r.id)))],
          cells,
          laneRows: Number(lane!.rows),
          laneCostUsd: lane!.cost,
          sample: [...sample.values()],
        }
        if (!opts.commit) throw new DryRunPassed(proof)

        await tx.execute(sql`SELECT set_config('lock_timeout', ${LANE_LOCK_WAIT}, true)`)
        // why(invariant): the partition goes through an owner-run function, because the worker may connect as the non-owner role; it refuses a month the floor does not yet cover or a leaf that still holds rows.
        for (const m of covered) {
          await stmt(tx, deadline, LOCKED_STATEMENT_CAP_MS, sql`SELECT retire_provider_lane_partition(${m}::date)`)
        }
        await stmt(
          tx,
          deadline,
          LOCKED_STATEMENT_CAP_MS,
          sql`INSERT INTO provider_usage_retired_month (month, lane_rows, lane_cost_usd, readers_checked, sample)
              VALUES (${month}::date, ${proof.laneRows}, ${proof.laneCostUsd}::numeric, ${sql.param(proof.readers)}::text[], ${JSON.stringify(proof.sample)}::jsonb)
              ON CONFLICT (month) DO NOTHING`,
        )
        await stmt(tx, deadline, LOCKED_STATEMENT_CAP_MS, sql`DELETE FROM provider_lane_month_check WHERE month = ${month}::date`)
        return { ok: true, retired: true, proof }
      },
      // why(invariant): an empty config makes drizzle send a bare SET TRANSACTION, so the commit path passes none and runs at the default READ COMMITTED.
      opts.commit ? undefined : { isolationLevel: 'repeatable read' },
    )
  } catch (err) {
    if (err instanceof DryRunPassed) return { ok: true, retired: false, proof: err.proof }
    if (err instanceof Refusal) return { ok: false, reason: err.reason, mismatch: err.mismatch }
    return { ok: false, reason: err instanceof Error ? err.message : String(err), mismatch: null }
  }
}

async function recordVerdict(db: Db, v: MonthVerdict): Promise<void> {
  const m = v.mismatch
  await db.execute(sql`
    INSERT INTO provider_lane_month_check (month, checked_at, ready, reason, reader, unit, day, amount)
    VALUES (${v.month}::date, now(), ${v.ready}, ${v.reason}, ${m?.reader ?? null}, ${m?.unit ?? null},
            ${m?.day ?? null}::date, ${m ? Math.abs(Number(m.usd)) : null})
    ON CONFLICT (month) DO UPDATE SET
      checked_at = EXCLUDED.checked_at, ready = EXCLUDED.ready, reason = EXCLUDED.reason,
      reader = EXCLUDED.reader, unit = EXCLUDED.unit, day = EXCLUDED.day, amount = EXCLUDED.amount`)
}

async function retireOrCheck(
  db: Db,
  month: string,
  opts: { enabled: boolean; deadline?: number; readers: readonly LaneReader[] },
): Promise<{ retired: boolean; verdict: MonthVerdict }> {
  const out = await proveMonth(db, month, { commit: opts.enabled, deadline: opts.deadline, readers: opts.readers })
  if (out.ok) {
    const ready: MonthVerdict = { month, ready: true, reason: null, mismatch: null }
    if (!out.retired) await recordVerdict(db, ready)
    return { retired: out.retired, verdict: ready }
  }
  const verdict: MonthVerdict = { month, ready: false, reason: out.reason, mismatch: out.mismatch }
  await recordVerdict(db, verdict)
  return { retired: false, verdict }
}

export async function retireMonth(
  db: Db,
  month: string,
  opts: { deadline?: number; readers?: readonly LaneReader[] } = {},
): Promise<{ retired: true; readers: string[] } | { retired: false; reason: string }> {
  const out = await proveMonth(db, month, { commit: true, ...opts })
  if (out.ok) return { retired: true, readers: out.proof.readers }
  await recordVerdict(db, { month, ready: false, reason: out.reason, mismatch: out.mismatch })
  return { retired: false, reason: out.reason }
}

export type ProviderMonthStatus = 'retired' | 'ready' | 'refused' | 'not-checked'

export interface ProviderRetentionMonth {
  month: string
  status: ProviderMonthStatus
  reason: string | null
  checkedAt: string | null
}

export interface ProviderRetentionStatus {
  enabled: boolean
  retentionMonths: number
  archivedThrough: string | null
  months: ProviderRetentionMonth[]
  lateArrivals: { source: string; date: string; provider: string; firstSeenAt: string; lastSeenAt: string; passes: number }[]
}

export async function providerRetentionStatus(
  db: Pick<Db, 'execute'>,
  opts: { enabled?: boolean; retentionMonths?: number } = {},
): Promise<ProviderRetentionStatus> {
  const enabled = opts.enabled ?? process.env.PROVIDER_LANE_ARCHIVE_ENABLED === 'true'
  const retentionMonths = opts.retentionMonths ?? providerRetentionMonths()
  const floor = await readFloor(db)
  const eligible = await eligibleMonths(db, retentionMonths, floor)
  const checks = [
    ...(await db.execute<{ month: string; ready: boolean; reason: string | null; checked_at: string }>(sql`
      SELECT month::text AS month, ready, reason,
             to_char(checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS checked_at
        FROM provider_lane_month_check`)),
  ]
  const retired = [
    ...(await db.execute<{ month: string; retired_at: string }>(sql`
      SELECT month::text AS month, retired_at::text AS retired_at FROM provider_usage_retired_month`)),
  ]
  const byMonth = new Map<string, ProviderRetentionMonth>()
  for (const r of retired) byMonth.set(r.month, { month: r.month, status: 'retired', reason: null, checkedAt: r.retired_at })
  for (const m of eligible) {
    const c = checks.find((x) => x.month === m)
    byMonth.set(
      m,
      c
        ? { month: m, status: c.ready ? 'ready' : 'refused', reason: c.reason, checkedAt: c.checked_at }
        : { month: m, status: 'not-checked', reason: null, checkedAt: null },
    )
  }
  const lateArrivals = [
    ...(await db.execute<{ source: string; date: string; provider: string; first_seen_at: string; last_seen_at: string; passes: number }>(sql`
      SELECT source, date::text AS date, provider, first_seen_at::text AS first_seen_at,
             last_seen_at::text AS last_seen_at, passes
        FROM provider_usage_late_arrival ORDER BY date DESC, source LIMIT 200`)),
  ].map((r) => ({
    source: r.source,
    date: r.date,
    provider: r.provider,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    passes: Number(r.passes),
  }))
  return {
    enabled,
    retentionMonths,
    archivedThrough: floor,
    months: [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)),
    lateArrivals,
  }
}
