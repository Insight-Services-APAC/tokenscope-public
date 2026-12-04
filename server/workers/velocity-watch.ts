import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'
import { isoWeekStartUtc } from '../utils/period'
import {
  GOV_VELOCITY_SPIKE_THRESHOLD,
  loadGovernanceSettingResolver,
} from '../utils/governance-settings'
import { liveOf } from '../usage/m365-lane'

export interface VelocityWatchResult {
  teammatesScanned: number
  alertsDispatched: number
  cleared: number
  skippedExisting: number
}

const TRAILING_WEEKS = 4
const WINDOW_WEEKS = TRAILING_WEEKS + 1

interface WeeklyRow extends Record<string, unknown> {
  teammate_id: string
  email: string
  display_name: string | null
  region_id: string | null
  week_start: string
  week_usd: string
  incomplete: boolean | null
}

export async function runVelocityWatch(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date },
): Promise<VelocityWatchResult> {
  const now = opts?.now ?? new Date()
  const runStarted = await startRun(db)
  const currentWeekStart = isoWeekStartUtc(now)
  const windowStart = addWeeksUtc(currentWeekStart, -TRAILING_WEEKS)

  const thresholdFor = await loadGovernanceSettingResolver(db, GOV_VELOCITY_SPIKE_THRESHOLD)

  const rows = await db.execute<WeeklyRow>(sql`
    SELECT t.id::text AS teammate_id,
           t.email,
           t.display_name,
           t.region_id::text AS region_id,
           to_char(date_trunc('week', ar.ts_event AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week_start,
           SUM(ar.cost_usd)::float8::text AS week_usd,
           bool_or(ar.tool = 'm365-copilot' AND public.m365_credit_usd((ar.ts_event AT TIME ZONE 'UTC')::date) IS NULL) AS incomplete
    FROM teammate t
    JOIN ${liveOf('v_complete_usage')} ar ON ar.teammate_id = t.id
    WHERE ar.ts_event >= ${windowStart.toISOString()}::timestamptz
      AND ar.ts_event <  ${addWeeksUtc(currentWeekStart, 1).toISOString()}::timestamptz
      AND ar.identity_state IS DISTINCT FROM 'provisional'
      AND t.signed_in_at IS NOT NULL
    GROUP BY t.id, t.email, t.display_name, t.region_id, date_trunc('week', ar.ts_event AT TIME ZONE 'UTC')
    ORDER BY t.id, week_start
  `)

  const byTeammate = new Map<
    string,
    {
      email: string
      displayName: string | null
      regionId: string | null
      weeks: Map<string, number>
      incomplete: boolean
    }
  >()
  for (const r of rows) {
    let entry = byTeammate.get(r.teammate_id)
    if (!entry) {
      entry = {
        email: r.email,
        displayName: r.display_name,
        regionId: r.region_id,
        weeks: new Map(),
        incomplete: false,
      }
      byTeammate.set(r.teammate_id, entry)
    }
    if (r.incomplete) entry.incomplete = true
    entry.weeks.set(r.week_start, Number(r.week_usd))
  }

  let alertsDispatched = 0
  let skippedExisting = 0
  const currentWeekKey = currentWeekStart.toISOString().slice(0, 10)

  for (const [teammateId, info] of byTeammate) {
    if (info.incomplete) {
      await db.execute(sql`
        UPDATE alert_condition SET last_seen_at = clock_timestamp()
         WHERE kind = 'velocity-warning' AND subject_key = ${`teammate-week:${teammateId}:${currentWeekKey}`} AND cleared_at IS NULL`)
      continue
    }
    const series: number[] = []
    for (let i = WINDOW_WEEKS - 1; i >= 0; i--) {
      const wk = addWeeksUtc(currentWeekStart, -i)
      const key = wk.toISOString().slice(0, 10)
      series.push(info.weeks.get(key) ?? 0)
    }
    const currentUsd = info.weeks.get(currentWeekKey) ?? 0
    const priorWeeks = series.slice(0, TRAILING_WEEKS)
    const priorPopulated = priorWeeks.filter((w) => w > 0)
    if (priorPopulated.length < TRAILING_WEEKS) continue
    const meanUsd = priorWeeks.reduce((a, b) => a + b, 0) / TRAILING_WEEKS
    if (meanUsd <= 0) continue
    if (currentUsd <= meanUsd * (1 + thresholdFor(info.regionId))) continue

    const deltaPct = currentUsd / meanUsd - 1
    const pctRounded = Math.round(deltaPct * 100)

    const r = await reportCondition(
      db,
      'velocity-warning',
      { key: `teammate-week:${teammateId}:${currentWeekKey}`, teammateId, regionId: info.regionId },
      {
        line: `You spent ${pctRounded}% more this week than in a typical week`,
        weeklySeries: series.map((n) => roundTo(n, 2)),
        meanUsd: roundTo(meanUsd, 2),
        currentUsd: roundTo(currentUsd, 2),
        deltaPct,
        relatedEntityKind: 'teammate',
        relatedEntityId: teammateId,
      },
    )
    if (!r.opened) {
      skippedExisting += 1
      continue
    }
    alertsDispatched += 1
  }

  const cleared = await clearUnseen(db, 'velocity-warning', runStarted)

  return {
    cleared,
    teammatesScanned: byTeammate.size,
    alertsDispatched,
    skippedExisting,
  }
}

function addWeeksUtc(d: Date, weeks: number): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 7 * weeks, 0, 0, 0, 0),
  )
}

function roundTo(n: number, places: number): number {
  const m = 10 ** places
  return Math.round(n * m) / m
}
