import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { REFRESH_DAYS, LEGACY_WIDE_DAYS, WIDE_DAYS_KEY, rollupLookbackSinceSql } from '../workers/usage-rollup'
import { sourceWritesSql } from './source-writes'
import { noteTiming, timePhase } from '../observability/request-timing'

const shiftDay = (day: string, by: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + by * 86_400_000).toISOString().slice(0, 10)

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const MAX_RUN_AGE_MINUTES = 45

export interface RollupGate {
  settledThrough: string
  todayUtc: string
  readonly live?: LiveCopy
}

export interface LiveCopy {
  readonly teammateId: string
  readonly from: string
  readonly to: string
  readonly relation: string
}

export interface RollupCoverage {
  readonly todayUtc: string
  readonly horizonDays: number
  readonly pendingRebuilds: ReadonlyArray<{ readonly first: string; readonly last: string }>
}

export async function resolveRollupCoverage(
  tx: Tx,
  nowIso: string,
  teammateId: string,
): Promise<RollupCoverage | null> {
  const todayUtc = nowIso.slice(0, 10)
  const [row] = [
    ...(await tx.execute<{
      backfilled: boolean
      wide_today: boolean
      run_fresh: boolean
      refresh_pending: boolean
      rebuild_spans: string[] | null
      wide_days: string | null
    }>(sql`
      SELECT
        (SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = ${WIDE_DAYS_KEY}) AS wide_days,
        EXISTS (SELECT 1 FROM kv_store
                 WHERE mount = 'usage-rollup' AND key = 'backfill-complete') AS backfilled,
        EXISTS (SELECT 1 FROM kv_store
                 WHERE mount = 'usage-rollup' AND key = 'wide-through'
                   AND value >= (${todayUtc}::date - 1)::text) AS wide_today,
        EXISTS (SELECT 1 FROM worker_run
                 WHERE worker_name = 'usage-rollup' AND status = 'success'
                   AND started_at > now() - (${String(MAX_RUN_AGE_MINUTES)} || ' minutes')::interval)
          AS run_fresh,
        EXISTS (SELECT 1 FROM usage_rollup_refresh
                 WHERE teammate_id = ${teammateId}::uuid) AS refresh_pending,
        (SELECT array_agg(first_day::text || '/' || last_day::text)
           FROM usage_rollup_rebuild
          WHERE people IS NULL OR ${teammateId}::uuid = ANY(people)) AS rebuild_spans
    `)),
  ]
  const closedBy = !row?.backfilled
    ? 'no-backfill'
    : !row.wide_today
      ? 'no-sweep'
      : !row.run_fresh
        ? 'run-stale'
        : row.refresh_pending
          ? 'refresh-pending'
          : null
  noteTiming('gate-coverage', closedBy ?? 'open')
  if (closedBy || !row) return null
  const swept = row.wide_days != null && /^\d+$/.test(row.wide_days) ? Number(row.wide_days) : LEGACY_WIDE_DAYS
  const pendingRebuilds = (row.rebuild_spans ?? []).map((span) => {
    const [first, last] = span.split('/')
    return { first: first!, last: last! }
  })
  return { todayUtc, horizonDays: Math.min(REFRESH_DAYS, swept), pendingRebuilds }
}

function currencyDays(coverage: RollupCoverage, window: { startIso: string; endIso: string }) {
  const settledThroughDay = new Date(
    Date.parse(`${coverage.todayUtc}T00:00:00.000Z`) - 86_400_000,
  )
    .toISOString()
    .slice(0, 10)
  const lastWholeDay = new Date(
    Date.parse(`${new Date(window.endIso).toISOString().slice(0, 10)}T00:00:00.000Z`) - 86_400_000,
  )
    .toISOString()
    .slice(0, 10)
  return {
    settledThroughDay,
    startDay: new Date(window.startIso).toISOString().slice(0, 10),
    throughDay: lastWholeDay < settledThroughDay ? lastWholeDay : settledThroughDay,
  }
}

// why(invariant): a write `c` (day, tool, w) the rollup has not taken: no rebuild of its slice, nor of that person's cells of the tool, is newer.
const notRebuiltSinceSql = (teammate: SQL) => sql`NOT EXISTS (
             SELECT 1 FROM usage_rollup_slice s
              WHERE s.day = c.day AND s.tool IN (c.tool, '')
                AND s.sessions_at >= c.w + interval '1 minute'
           )
       AND NOT EXISTS (
             SELECT 1 FROM usage_rollup_daily r
              WHERE r.day = c.day AND r.tool = c.tool AND r.teammate_id = ${teammate}
                AND r.sessions_at >= c.w + interval '1 minute'
           )`

const olderStaleSql = (teammateId: string, beforeDay: string) => sql`EXISTS (
    SELECT 1
      FROM (
        SELECT day, tool, MAX(w) AS w FROM (
          ${sourceWritesSql({
            since: rollupLookbackSinceSql(),
            teammateId,
            days: { from: sql`'-infinity'::date`, toInclusive: sql`(${beforeDay}::date - 1)` },
          })}
        ) w GROUP BY day, tool
      ) c
     WHERE ${notRebuiltSinceSql(sql`${teammateId}::uuid`)}
  )`

export async function resolveRollupGates(
  tx: Tx,
  coverage: RollupCoverage | null,
  windows: ReadonlyArray<{ startIso: string; endIso: string }>,
  nowIso: string,
  teammateId: string,
  names?: readonly string[],
): Promise<Array<RollupGate | null>> {
  return (await resolveGates(tx, coverage, windows, nowIso, teammateId, names)).gates
}

export async function resolveRollupGatesAndOlder(
  tx: Tx,
  coverage: RollupCoverage | null,
  windows: ReadonlyArray<{ startIso: string; endIso: string }>,
  nowIso: string,
  teammateId: string,
  names: readonly string[] | undefined,
  beforeDay: string,
): Promise<{ gates: Array<RollupGate | null>; olderCurrent: boolean }> {
  const r = await resolveGates(tx, coverage, windows, nowIso, teammateId, names, beforeDay)
  return { gates: r.gates, olderCurrent: r.olderStale === false }
}

// why(perf): the days of a window older than the sweep horizon (the recap's month before, read on days 3 to 7 of a month; My usage's This quarter and Year to date) are served by the rollup on its write signals and rebuild requests, the guarantee the untagged list already relies on (docs/design/usage-rollup-lane.md, "Who reads it"); the days inside the horizon keep the plain gate.
// A stale older day, or a rebuild pending on the window's older days, still sends the whole window raw.
export async function resolveClosedWindowGates(
  tx: Tx,
  coverage: RollupCoverage | null,
  windows: ReadonlyArray<{ startIso: string; endIso: string }>,
  nowIso: string,
  teammateId: string,
  names?: readonly string[],
): Promise<Array<RollupGate | null>> {
  if (!coverage) return windows.map(() => null)
  const horizonStart = Date.parse(`${coverage.todayUtc}T00:00:00.000Z`) - coverage.horizonDays * 86_400_000
  const horizonIso = new Date(horizonStart).toISOString()
  const reaches = windows.map(
    // why(invariant): a window running to now (This quarter, Year to date) is welcome: only its older days are proven here, and its days from the horizon on take the plain gate, which already serves a live end.
    (w) =>
      Date.parse(w.startIso) < horizonStart &&
      isUtcMidnight(w.startIso) &&
      (isUtcMidnight(w.endIso) || Date.parse(w.endIso) > horizonStart),
  )
  if (!reaches.some(Boolean)) return resolveRollupGates(tx, coverage, windows, nowIso, teammateId, names)
  const wholly = windows.map((w, i) => reaches[i]! && Date.parse(w.endIso) <= horizonStart)
  const asked = windows.map((w, i) => (reaches[i] && !wholly[i] ? { startIso: horizonIso, endIso: w.endIso } : w))
  const horizonDay = horizonIso.slice(0, 10)
  const { gates, olderCurrent } = await resolveRollupGatesAndOlder(tx, coverage, asked, nowIso, teammateId, names, horizonDay)
  return gates.map((gate, i) => {
    if (!reaches[i]) return gate
    const label = `gate-${names?.[i] ?? i}`
    if (!olderCurrent) {
      noteTiming(label, 'older-stale')
      return null
    }
    const w = windows[i]!
    const firstDay = w.startIso.slice(0, 10)
    const lastOlderDay = shiftDay(wholly[i] ? w.endIso.slice(0, 10) : horizonDay, -1)
    if (coverage.pendingRebuilds.some((r) => r.last >= firstDay && r.first <= lastOlderDay)) {
      noteTiming(label, 'older-rebuild')
      return null
    }
    const served = wholly[i] ? { settledThrough: currencyDays(coverage, w).settledThroughDay, todayUtc: coverage.todayUtc } : gate
    noteTiming(label, served ? 'older-trusted' : 'older-tail-shut')
    return served
  })
}

// why(perf): the days written to are read once and kept (MATERIALIZED), whatever the number of windows; without it Postgres folds them into the per-window lookup and reads the person's records again for each (3 x 113,000 rows for a busy day on My usage).
async function resolveGates(
  tx: Tx,
  coverage: RollupCoverage | null,
  windows: ReadonlyArray<{ startIso: string; endIso: string }>,
  nowIso: string,
  teammateId: string,
  names?: readonly string[],
  olderBeforeDay?: string,
): Promise<{ gates: Array<RollupGate | null>; olderStale: boolean | null }> {
  if (!coverage || windows.length === 0) return { gates: windows.map(() => null), olderStale: null }
  const note = (i: number, label: string) => noteTiming(`gate-${names?.[i] ?? i}`, label)
  const todayUtc = coverage.todayUtc
  const days = windows.map((w) => currencyDays(coverage, w))

  const horizonStart = new Date(Date.parse(`${todayUtc}T00:00:00.000Z`) - coverage.horizonDays * 86_400_000)
  const asked = windows
    .map((w, i) => ({ i, d: days[i]! }))
    .filter(({ i }) => Date.parse(windows[i]!.startIso) >= horizonStart.getTime())
    .filter(({ d }) => d.throughDay >= d.startDay)
  if (asked.length === 0) {
    let olderStale: boolean | null = null
    if (olderBeforeDay !== undefined) {
      const [row] = [
        ...(await timePhase('gate-read-older', () => tx.execute<{ stale: boolean }>(sql`
          SELECT ${olderStaleSql(teammateId, olderBeforeDay)} AS stale`))),
      ]
      olderStale = row?.stale === true
    }
    const gates = windows.map((_, i) => {
      if (Date.parse(windows[i]!.startIso) < horizonStart.getTime()) {
        note(i, 'horizon')
        return null
      }
      note(i, 'open')
      return { settledThrough: days[i]!.settledThroughDay, todayUtc }
    })
    return { gates, olderStale }
  }

  const scanFrom = asked.reduce((a, x) => (x.d.startDay < a ? x.d.startDay : a), asked[0]!.d.startDay)
  const scanTo = asked.reduce((a, x) => (x.d.throughDay > a ? x.d.throughDay : a), asked[0]!.d.throughDay)
  const wanted = sql.join(
    asked.map(({ i, d }) => sql`(${String(i)}::int, ${d.startDay}::date, ${d.throughDay}::date)`),
    sql`, `,
  )

  const rows = [
    ...(await timePhase(`gate-read-${names?.join('-') ?? 'all'}`, () => tx.execute<{ i: number; first_stale: string | null; older_stale: boolean | null }>(sql`
      WITH asked (i, start_day, through_day) AS (VALUES ${wanted}),
      writes AS (
        ${sourceWritesSql({
          since: rollupLookbackSinceSql(),
          teammateId,
          days: { from: sql`${scanFrom}::date`, toInclusive: sql`${scanTo}::date` },
        })}
      ), cand AS MATERIALIZED (SELECT day, tool, MAX(w) AS w FROM writes GROUP BY day, tool)
      SELECT a.i, (
        SELECT MIN(c.day)::text FROM cand c
         WHERE c.day >= a.start_day AND c.day <= a.through_day
           AND NOT EXISTS (
             SELECT 1 FROM usage_rollup_slice s
              WHERE s.day = c.day AND s.tool IN (c.tool, '')
                AND s.sessions_at >= c.w + interval '1 minute'
           )
           AND NOT EXISTS (
             SELECT 1 FROM usage_rollup_daily r
              WHERE r.day = c.day AND r.tool = c.tool AND r.teammate_id = ${teammateId}::uuid
                AND r.sessions_at >= c.w + interval '1 minute'
           )
      ) AS first_stale,
      ${olderBeforeDay !== undefined ? olderStaleSql(teammateId, olderBeforeDay) : sql`NULL::boolean`} AS older_stale
      FROM asked a
    `))),
  ]
  const firstStaleByIndex = new Map(rows.map((r) => [Number(r.i), r.first_stale]))
  const olderStale = olderBeforeDay === undefined ? null : rows.some((r) => r.older_stale === true)

  const gates = windows.map((w, i): RollupGate | null => {
    if (Date.parse(w.startIso) < horizonStart.getTime()) {
      note(i, 'horizon')
      return null
    }
    const d = days[i]!
    const firstPending = coverage.pendingRebuilds
      .filter((r) => r.last >= d.startDay && r.first <= d.throughDay)
      .reduce<string | null>((a, r) => (a === null || r.first < a ? r.first : a), null)
    const stale = firstStaleByIndex.get(i) ?? null
    const firstStale = stale !== null && (firstPending === null || stale <= firstPending) ? stale : firstPending
    const cause = firstStale !== null && firstStale === stale ? 'stale' : 'rebuild'
    if (!firstStale) {
      note(i, 'open')
      return { settledThrough: d.settledThroughDay, todayUtc }
    }
    const before = shiftDay(firstStale, -1)
    if (before < d.startDay) {
      note(i, `${cause}-all`)
      return null
    }
    note(i, `${cause}-tail`)
    return { settledThrough: before, todayUtc }
  })
  return { gates, olderStale }
}

export async function resolveRollupGate(
  tx: Tx,
  window: { startIso: string; endIso: string },
  nowIso: string,
  teammateId: string,
): Promise<RollupGate | null> {
  const coverage = await resolveRollupCoverage(tx, nowIso, teammateId)
  if (!coverage) return null
  const [gate] = await resolveRollupGates(tx, coverage, [window], nowIso, teammateId)
  return gate ?? null
}

export interface EveryoneGate {
  readonly settledThrough: string
  readonly apart: readonly string[]
}

// why(perf): one gate for the whole window and every person, for a reader that must not miss anyone (the base-allowance candidate pass); the rollup answers up to settledThrough for everyone but `apart`, who are read live. The per-person proofs only ever fall back to live, so this is the per-person gate made stricter: a day is settled only when no table anywhere wrote after its slice stamp, and a person with a queued refresh or a person-specific rebuild in the window is apart.
export async function resolveEveryoneGate(
  tx: Tx,
  coverage: RollupCoverage | null,
  window: { startIso: string; endIso: string },
): Promise<EveryoneGate | null> {
  if (!coverage) return null
  const d = currencyDays(coverage, window)
  const horizonStart = Date.parse(`${coverage.todayUtc}T00:00:00.000Z`) - coverage.horizonDays * 86_400_000
  if (Date.parse(window.startIso) < horizonStart || d.throughDay < d.startDay) return null
  const [row] = [
    ...(await timePhase('gate-read-everyone', () => tx.execute<{ first_stale: string | null; apart: string[] | null }>(sql`
      WITH writes AS (
        ${sourceWritesSql({
          since: rollupLookbackSinceSql(),
          days: { from: sql`${d.startDay}::date`, toInclusive: sql`${d.throughDay}::date` },
        })}
      ), cand AS (SELECT day, tool, MAX(w) AS w FROM writes GROUP BY day, tool)
      SELECT (
        SELECT MIN(c.day)::text FROM cand c
         WHERE NOT EXISTS (
           SELECT 1 FROM usage_rollup_slice s
            WHERE s.day = c.day AND s.tool IN (c.tool, '')
              AND s.sessions_at >= c.w + interval '1 minute')
      ) AS first_stale,
      ARRAY(
        SELECT f.teammate_id::text FROM usage_rollup_refresh f
        UNION
        SELECT p::text FROM usage_rollup_rebuild b CROSS JOIN LATERAL unnest(b.people) AS p
         WHERE b.people IS NOT NULL AND b.last_day >= ${d.startDay}::date
      ) AS apart
    `))),
  ]
  const firstPending = coverage.pendingRebuilds
    .filter((r) => r.last >= d.startDay && r.first <= d.throughDay)
    .reduce<string | null>((a, r) => (a === null || r.first < a ? r.first : a), null)
  const stale = row?.first_stale ?? null
  const firstStale = stale !== null && (firstPending === null || stale <= firstPending) ? stale : firstPending
  const settledThrough = firstStale === null ? d.throughDay : shiftDay(firstStale, -1)
  noteTiming('gate-everyone', firstStale === null ? 'open' : settledThrough < d.startDay ? 'all' : 'tail')
  if (settledThrough < d.startDay) return null
  return { settledThrough, apart: row?.apart ?? [] }
}

export interface SplitBounds {
  rollupFrom: string
  rollupTo: string | null
  liveFrom: string
}

const isUtcMidnight = (iso: string) => new Date(iso).toISOString().slice(10) === 'T00:00:00.000Z'

// why(perf): with nothing in the window settled yet (the first UTC day of a month) the rollup arm is left out, not given a null last day: the null bound planned a sequential read of the whole rollup table in the volume gate.
export const settledArm = (b: SplitBounds, arm: SQL): SQL => (b.rollupTo === null ? sql`` : sql`${arm}
        UNION ALL`)

export function splitBounds(
  gate: RollupGate,
  window: { startIso: string; endIso: string },
): SplitBounds | null {
  const startDay = new Date(window.startIso).toISOString().slice(0, 10)
  const endDayExclusive = new Date(window.endIso).toISOString().slice(0, 10)
  const lastWholeDay = new Date(Date.parse(`${endDayExclusive}T00:00:00.000Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10)
  const cappedTo = lastWholeDay < gate.settledThrough ? lastWholeDay : gate.settledThrough
  const rollupTo = cappedTo < startDay ? null : cappedTo
  const liveDay = shiftDay(gate.settledThrough, 1)
  const liveFromDay = `${liveDay}T00:00:00.000Z`
  const liveFrom = liveFromDay > window.startIso ? liveFromDay : window.startIso

  if (rollupTo !== null && !isUtcMidnight(window.startIso)) return null
  if (!isUtcMidnight(window.endIso) && endDayExclusive < liveDay) return null

  return { rollupFrom: startDay, rollupTo, liveFrom }
}

export interface ProjectOwnGate {
  readonly settledThrough: string
  readonly todayUtc: string
  readonly spanStart: string
  readonly members: readonly string[]
  // why(perf): everyone the rollup may not hold in full over the span (a write after the rebuild, a queued refresh or rebuild), whether or not they are known on the project. Nobody else can have a settled row it lacks, so the live read asks for these people only and not for the project's every raw row; left out, that read stays whole.
  readonly unproven?: readonly string[]
  // why(perf): the archive floor (null: nothing archived) comes from the members statement, so the model readers take it as a plain date and add nothing to their SQL until a month is retired.
  readonly archiveFloor: string | null
}

// why(invariant): a write recorded over a minute before its day's all-tools slice stamp can never be stale, so when every day has one the
// scan starts at the oldest stamp; the newest write of any group that could be stale is still read. A day without one keeps the lookback.
const coveredUntilSql = (fromDay: string, throughDay: string) => sql`COALESCE((
    SELECT CASE WHEN COUNT(s.sessions_at) = COUNT(*) THEN MIN(s.sessions_at) END
      FROM generate_series(${fromDay}::date, ${throughDay}::date, interval '1 day') AS g(d)
      LEFT JOIN usage_rollup_slice s ON s.day = g.d::date AND s.tool = ''
  ) - interval '1 minute', '-infinity'::timestamptz)`

// why(invariant): days before the sweep horizon are proven by their write signals and rebuild requests alone, as in resolveClosedWindowGates (docs/design/usage-rollup-lane.md, R12 and R13); that serves the month a recent month is compared with, so a request with no window inside the horizon is still read live.
export async function resolveProjectOwnGate(
  tx: Tx,
  nowIso: string,
  projectId: string,
  starts: readonly string[],
): Promise<ProjectOwnGate | null> {
  const todayUtc = nowIso.slice(0, 10)
  const settledThrough = shiftDay(todayUtc, -1)
  const horizonDay = shiftDay(todayUtc, -REFRESH_DAYS)
  const startDays = starts.map((s) => new Date(s).toISOString().slice(0, 10))
  if (!startDays.some((d) => d >= horizonDay)) {
    noteTiming('gate-members', 'horizon')
    return null
  }
  const spanStart = startDays.reduce((a, d) => (d < a ? d : a))
  const hasSettled = spanStart <= settledThrough
  const recentFrom = spanStart < horizonDay ? horizonDay : spanStart
  const settled = hasSettled ? sql`TRUE` : sql`FALSE`
  const spans = [
    {
      since: sql`GREATEST(${rollupLookbackSinceSql()}, ${coveredUntilSql(recentFrom, settledThrough)})`,
      from: recentFrom,
      to: settledThrough,
    },
    ...(spanStart < recentFrom ? [{ since: rollupLookbackSinceSql(), from: spanStart, to: shiftDay(recentFrom, -1) }] : []),
  ]
  const writesOf = (people: SQL, ledgerOnly?: { projectId?: string }) =>
    sql.join(
      spans.map((span) =>
        sourceWritesSql({
          since: span.since,
          people: sql`ARRAY(${people})`,
          days: { from: sql`${span.from}::date`, toInclusive: sql`${span.to}::date` },
          ledgerOnly,
        }),
      ),
      sql` UNION ALL `,
    )
  const staleOf = (writes: SQL) => sql`
        SELECT c.teammate_id
          FROM (SELECT teammate_id, day, tool, MAX(w) AS w FROM (${writes}) x GROUP BY teammate_id, day, tool) c
         WHERE ${notRebuiltSinceSql(sql`c.teammate_id`)}`
  const [row] = [
    ...(await timePhase('gate-read-members', () =>
      tx.execute<{
        backfilled: boolean
        wide_today: boolean
        run_fresh: boolean
        archive_floor: string | null
        candidates: number
        members: string[]
        unproven: string[]
      }>(sql`
      WITH cand AS MATERIALIZED (
        SELECT DISTINCT rd.teammate_id
          FROM usage_rollup_daily rd
         WHERE ${settled}
           AND rd.project_id = ${projectId}::uuid
           AND rd.basis <> 'assigned'
           AND rd.day >= ${spanStart}::date AND rd.day <= ${settledThrough}::date
      ), known AS MATERIALIZED (
        -- why(invariant): everyone who can have own usage here by any road but a ledger row (docs/design/usage-rollup-lane.md, R13): a cell, a default, a rest-of-day row or a Microsoft 365 session.
        SELECT teammate_id FROM cand
        UNION
        SELECT ef.teammate_id FROM usage_effective ef
         WHERE ${settled} AND ef.shares @> jsonb_build_array(jsonb_build_object('p', ${projectId}::uuid, 'b', 'own-default'))
        UNION
        SELECT uu.teammate_id FROM unaccounted_usage uu
         WHERE uu.project_id = ${projectId}::uuid AND uu.day >= ${spanStart}::date AND uu.day <= ${settledThrough}::date
        UNION
        SELECT ms.teammate_id FROM m365_session ms
         WHERE ms.project_id = ${projectId}::uuid AND ms.day >= ${spanStart}::date AND ms.day <= ${settledThrough}::date
      ), waiting AS MATERIALIZED (
        SELECT b.people FROM usage_rollup_rebuild b
         WHERE LEAST(b.first_day, COALESCE(b.rewind_day, b.first_day)) <= ${settledThrough}::date
           AND b.last_day >= ${spanStart}::date
      ), unproven AS MATERIALIZED (
        ${staleOf(writesOf(sql`SELECT teammate_id FROM known`))}
        UNION
        SELECT late.teammate_id FROM (${staleOf(writesOf(sql`SELECT id FROM teammate WHERE ${settled}`, {}))}) late
         WHERE EXISTS (${writesOf(sql`SELECT late.teammate_id`, { projectId })})
        UNION
        SELECT f.teammate_id FROM usage_rollup_refresh f
        UNION
        SELECT p FROM waiting CROSS JOIN LATERAL unnest(waiting.people) AS p
      )
      SELECT
        (SELECT archived_through::text FROM provider_usage_archive_state WHERE id = 'singleton') AS archive_floor,
        EXISTS (SELECT 1 FROM kv_store WHERE mount = 'usage-rollup' AND key = 'backfill-complete') AS backfilled,
        EXISTS (SELECT 1 FROM kv_store
                 WHERE mount = 'usage-rollup' AND key = 'wide-through'
                   AND value >= (${todayUtc}::date - 1)::text) AS wide_today,
        EXISTS (SELECT 1 FROM worker_run
                 WHERE worker_name = 'usage-rollup' AND status = 'success'
                   AND started_at > now() - (${String(MAX_RUN_AGE_MINUTES)} || ' minutes')::interval) AS run_fresh,
        (SELECT COUNT(*)::int FROM cand) AS candidates,
        ARRAY(SELECT cand.teammate_id::text FROM cand
               WHERE NOT EXISTS (SELECT 1 FROM waiting WHERE waiting.people IS NULL)
                 AND cand.teammate_id NOT IN (SELECT u.teammate_id FROM unproven u WHERE u.teammate_id IS NOT NULL)) AS members,
        ARRAY(SELECT u.teammate_id::text FROM unproven u WHERE u.teammate_id IS NOT NULL) AS unproven
    `),
    )),
  ]
  const closedBy = !row?.backfilled ? 'no-backfill' : !row.wide_today ? 'no-sweep' : !row.run_fresh ? 'run-stale' : null
  if (closedBy || !row) {
    noteTiming('gate-members', closedBy ?? 'closed')
    return null
  }
  noteTiming('gate-members', `${row.members.length}-of-${row.candidates}`)
  return { settledThrough, todayUtc, spanStart, members: row.members, unproven: row.unproven, archiveFloor: row.archive_floor }
}
