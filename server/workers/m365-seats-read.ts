import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { PreviewSwitchedOffError } from '../db/preview-features'
import { assertM365RunStillValid, m365RunStart, M365TenantChangedError } from '../m365/run-guard'
import { WORKER_GRAPH_RETRIES } from '../azure/directory'
import * as m365 from '../azure/m365-cost'
import { isIdle, recomputeSeatUnits, recordSeatUnitDay } from '../m365/seats'
import { ROSTER_USABLE_HOURS } from '../reconciliation/directory-roster'
import { utcDay } from '../../shared/reports/clock'
import { markThrottled, readChanged, readGood, readStatus } from './m365-credits-pull'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_SEATS_BUDGET_MS = 150_000

export interface M365SeatsResult {
  skipped?: 'switch-off' | 'not-connected' | 'waiting-retry-after'
  read: 'ok' | 'missing' | 'denied' | 'throttled' | 'failed' | 'schema' | 'not-read'
  rows: number
  namesHidden?: boolean
  licences?: 'current' | 'unavailable'
}

interface SeatActivity {
  upn: string
  last: string | null
  apps: Record<string, string>
  refresh: string
}

export function seatActivity(r: m365.SeatReportRow): SeatActivity {
  const apps: Record<string, string> = {}
  for (const [app, field] of Object.entries(m365.SEAT_APPS)) {
    const d = r[field]
    if (d) apps[app] = d
  }
  const days = [r.lastActivityDate, ...Object.values(apps)].filter((d): d is string => !!d)
  return { upn: r.userPrincipalName.trim().toLowerCase(), last: days.length ? days.sort().at(-1)! : null, apps, refresh: r.reportRefreshDate }
}

export function latestPerPerson(rows: readonly m365.SeatReportRow[]): SeatActivity[] {
  const byUpn = new Map<string, SeatActivity>()
  for (const row of rows) {
    const a = seatActivity(row)
    const held = byUpn.get(a.upn)
    if (!held || (a.last ?? '') > (held.last ?? '')) byUpn.set(a.upn, a)
  }
  return [...byUpn.values()]
}

export async function runM365SeatsRead(db: Db, opts: { now?: () => number; budgetMs?: number } = {}): Promise<M365SeatsResult> {
  const now = opts.now ?? Date.now
  const today = utcDay(now())
  const result: M365SeatsResult = { read: 'not-read', rows: 0 }
  const start = await m365RunStart(db)
  if ('skipped' in start) return { ...result, skipped: start.skipped }
  const { token } = start
  const [wait] = [
    ...(await db.execute<{ until: string | null }>(sql`
      SELECT max(retry_after)::text AS until FROM m365_read_status WHERE read = 'seat_report' AND retry_after > now()`)),
  ]
  if (wait?.until) return { ...result, skipped: 'waiting-retry-after' }

  try {
    const out = await m365.seatReport({ retries: WORKER_GRAPH_RETRIES, deadline: now() + (opts.budgetMs ?? M365_SEATS_BUDGET_MS) })
    if (out.kind === 'throttled') {
      await markThrottled(db, token, 'seat_report', now() + out.retryAfterMs)
      return { ...result, read: 'throttled' }
    }
    if (out.kind === 'schema') {
      await readChanged(db, token, 'seat_report', out.detail)
      return { ...result, read: 'schema' }
    }
    if (out.kind === 'denied') {
      await readStatus(db, token, 'seat_report', { permission: 'missing', error: `HTTP ${out.status}` })
      return { ...result, read: 'denied' }
    }
    if (out.kind === 'failed') {
      await readStatus(db, token, 'seat_report', { permission: 'error', error: out.detail })
      return { ...result, read: 'failed' }
    }
    if (out.kind === 'missing') return { ...result, read: 'missing' }

    const people = latestPerPerson(out.rows)
    const refresh = people.map((p) => p.refresh).sort().at(-1) ?? null
    const activeInWindow = refresh ? people.filter((p) => !isIdle(p.last, refresh)).length : 0

    await db.transaction(async (tx) => {
      await assertM365RunStillValid(tx, token)
      await tx.execute(sql`SELECT 1 FROM directory_roster_read FOR SHARE`)
      const [match] = [
        ...(await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM directory_roster
           WHERE upn IN (SELECT jsonb_array_elements_text(${JSON.stringify(people.map((p) => p.upn))}::jsonb))`)),
      ]
      const namesHidden = people.length > 0 && Number(match?.n ?? 0) === 0
      result.namesHidden = namesHidden
      await tx.execute(sql`DELETE FROM m365_seat_activity`)
      if (!namesHidden && people.length > 0) {
        await tx.execute(sql`
          INSERT INTO m365_seat_activity (upn, last_activity_date, app_last, report_refresh_date)
          SELECT x.upn, x.last::date, x.apps, x.refresh::date
            FROM jsonb_to_recordset(${JSON.stringify(people)}::jsonb) AS x(upn text, last text, apps jsonb, refresh text)`)
      }
      const [basis] = [
        ...(await tx.execute<{ read_at: string }>(sql`
          SELECT rr.read_at::text AS read_at FROM directory_roster_read rr
           WHERE rr.read_at > now() - make_interval(hours => ${ROSTER_USABLE_HOURS})
             AND EXISTS (SELECT 1 FROM directory_roster)
             AND NOT EXISTS (SELECT 1 FROM directory_roster WHERE assigned_sku_ids IS NULL)`)),
      ]
      result.licences = basis ? 'current' : 'unavailable'
      await tx.execute(sql`
        INSERT INTO m365_seat_read (singleton, read_at, report_refresh_date, rows, names_hidden, active_28d, licences_read_at)
        VALUES (true, now(), ${refresh}::date, ${people.length}, ${namesHidden}, ${activeInWindow}, ${basis?.read_at ?? null}::timestamptz)
        ON CONFLICT (singleton) DO UPDATE SET read_at = now(), report_refresh_date = EXCLUDED.report_refresh_date,
               rows = EXCLUDED.rows, names_hidden = EXCLUDED.names_hidden, active_28d = EXCLUDED.active_28d,
               licences_read_at = coalesce(EXCLUDED.licences_read_at, m365_seat_read.licences_read_at)`)
      if (basis) {
        await recomputeSeatUnits(tx, namesHidden)
        await recordSeatUnitDay(tx, { tenantId: token.tenantId, day: today, reportRefreshDate: refresh })
      } else if (namesHidden || refresh === null) {
        // why(invariant): the seat counts stay from the last usable directory read, but this report cannot say which of them are idle.
        await tx.execute(sql`UPDATE m365_seat_unit SET idle = NULL`)
      }
    })
    await readGood(db, token, 'seat_report')
    return { ...result, read: 'ok', rows: people.length }
  } catch (e) {
    if (e instanceof PreviewSwitchedOffError) return { ...result, skipped: 'switch-off' }
    if (e instanceof M365TenantChangedError) return { ...result, skipped: 'not-connected' }
    throw e
  }
}
