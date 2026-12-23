import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { MicrosoftSeatDay } from '../../shared/reports/microsoft-page'
import { fetchPeoplePage, type PeoplePageRequest } from '../reporting/engine/people-page'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_COPILOT_SKUS: readonly string[] = ['639dec6b-bb19-468b-871c-c5c441c4b0cb']

export const IDLE_WINDOW_DAYS = 28

export function isIdle(lastActivity: string | null, refreshDate: string): boolean {
  if (lastActivity === null) return true
  const from = new Date(`${refreshDate}T00:00:00Z`)
  from.setUTCDate(from.getUTCDate() - (IDLE_WINDOW_DAYS - 1))
  return lastActivity < from.toISOString().slice(0, 10)
}

export const seatSkus = () => sql`${sql.param([...M365_COPILOT_SKUS])}::text[]`

export const idleWindowStart = sql`(SELECT report_refresh_date - ${IDLE_WINDOW_DAYS - 1}::int FROM m365_seat_read)`

// why(invariant): idle is unknown when names are hidden or Microsoft's report had no rows (no report day): nobody measured use, so no seat may be called idle.
export async function recomputeSeatUnits(db: Pick<Db, 'execute'>, namesHidden: boolean): Promise<void> {
  await db.execute(sql`DELETE FROM m365_seat_unit`)
  await db.execute(sql`
    INSERT INTO m365_seat_unit (org_unit_id, region_id, seats, idle)
    SELECT t.org_unit_id, max(ou.region_id::text)::uuid, count(*)::int,
           CASE WHEN ${namesHidden} OR (SELECT report_refresh_date FROM m365_seat_read) IS NULL THEN NULL
                ELSE count(*) FILTER (WHERE a.last_activity_date IS NULL OR a.last_activity_date < ${idleWindowStart})::int END
      FROM directory_roster r
      LEFT JOIN teammate t ON t.entra_oid = r.oid
      LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
      LEFT JOIN m365_seat_activity a ON a.upn = r.upn
     WHERE r.assigned_sku_ids && ${seatSkus()}
     GROUP BY t.org_unit_id`)
}

// why(invariant): called only after recomputeSeatUnits, in its transaction and with a usable directory read, so no seats at all is a known zero (one row, no unit); a day with no rows stays a gap.
export async function recordSeatUnitDay(
  db: Pick<Db, 'execute'>,
  at: { tenantId: string; day: string; reportRefreshDate: string | null },
): Promise<void> {
  await db.execute(sql`DELETE FROM m365_seat_unit_day WHERE tenant_id = ${at.tenantId} AND day = ${at.day}::date`)
  await db.execute(sql`
    INSERT INTO m365_seat_unit_day (day, tenant_id, org_unit_id, business_unit_id, region_id, seats, idle, report_refresh_date)
    SELECT ${at.day}::date, ${at.tenantId}::text, u.org_unit_id, c.cost_owning_unit_id, u.region_id, u.seats, u.idle, ${at.reportRefreshDate}::date
      FROM (SELECT org_unit_id, region_id, seats, idle FROM m365_seat_unit
            UNION ALL
            SELECT NULL::uuid, NULL::uuid, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM m365_seat_unit)) u
      LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = u.org_unit_id`)
}

const HISTORY_DAYS = 365

// why(invariant): every unit counts, a removed one included, so a past day's total never changes; a day with no rows was not read and stays out. The connected tenant only: another tenant's seats are not this company's trend.
export async function seatHistory(db: Db, today: string): Promise<{ since: string | null; days: MicrosoftSeatDay[] }> {
  const rows = [
    ...(await db.execute<{ day: string; seats: number; idle: number | null }>(sql`
      SELECT d.day::text AS day, sum(d.seats)::int AS seats,
             CASE WHEN bool_or(d.idle IS NULL) THEN NULL ELSE sum(d.idle)::int END AS idle
        FROM m365_seat_unit_day d JOIN m365_tenant t ON t.tenant_id = d.tenant_id AND t.disconnected_at IS NULL
       WHERE d.day > ${today}::date - ${HISTORY_DAYS}::int AND d.day <= ${today}::date
       GROUP BY d.tenant_id, d.day ORDER BY d.day`)),
  ]
  return {
    since: rows[0]?.day ?? null,
    days: rows.map((r) => {
      const seats = Number(r.seats)
      const idle = r.idle === null ? null : Number(r.idle)
      return { day: r.day, seats, idle, active: idle === null ? null : seats - idle }
    }),
  }
}

export interface SeatUnitRow {
  orgUnitId: string | null
  unitName: string | null
  businessUnitId: string | null
  businessUnitName: string | null
  regionId: string | null
  seats: number
  idle: number | null
}

// why(invariant): with requireRead the rows count only while a tenant is connected and its licences were read, the rule the seats endpoint applies; a disconnect leaves the rows behind.
export async function seatUnits(
  db: Db,
  regionId: string | null,
  opts: { requireRead?: boolean } = {},
): Promise<SeatUnitRow[]> {
  return [
    ...(await db.execute<{ org_unit_id: string | null; name: string | null; bu_id: string | null; bu_name: string | null; region_id: string | null; seats: number; idle: number | null }>(sql`
      SELECT s.org_unit_id::text AS org_unit_id, ou.display_name AS name,
             c.cost_owning_unit_id::text AS bu_id, c.cost_owning_unit_name AS bu_name,
             s.region_id::text AS region_id, s.seats, s.idle
        FROM m365_seat_unit s LEFT JOIN org_unit ou ON ou.id = s.org_unit_id
        LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = s.org_unit_id
       WHERE ${regionId === null ? sql`true` : sql`s.region_id = ${regionId}::uuid`}
         AND ${
           opts.requireRead
             ? sql`EXISTS (SELECT 1 FROM m365_tenant WHERE disconnected_at IS NULL)
                   AND EXISTS (SELECT 1 FROM m365_seat_read WHERE licences_read_at IS NOT NULL)`
             : sql`true`
         }
       ORDER BY s.seats DESC, ou.display_name NULLS LAST`)),
  ].map((r) => ({ orgUnitId: r.org_unit_id, unitName: r.name, businessUnitId: r.bu_id, businessUnitName: r.bu_name, regionId: r.region_id, seats: Number(r.seats), idle: r.idle === null ? null : Number(r.idle) }))
}

// why(invariant): the reason seatUnits with requireRead returns nothing, named by the same two tests it applies.
export async function seatReadState(db: Db): Promise<'not-connected' | 'not-read' | 'read'> {
  const [row] = [
    ...(await db.execute<{ connected: boolean; read: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM m365_tenant WHERE disconnected_at IS NULL) AS connected,
             EXISTS (SELECT 1 FROM m365_seat_read WHERE licences_read_at IS NOT NULL) AS read`)),
  ]
  if (!row?.connected) return 'not-connected'
  return row.read ? 'read' : 'not-read'
}

export interface IdleSeat {
  name: string
  email: string | null
  unitName: string | null
  lastActivity: string | null
  inTokenScope: boolean
}

export interface IdleSeatPage {
  people: IdleSeat[]
  total: number
  matched: number
  nextCursor: string | null
  checksum: string
}

export async function idleSeats(db: Db, regionId: string | null, req: PeoplePageRequest): Promise<IdleSeatPage> {
  const perPerson = sql`
    SELECT r.oid AS key, r.display_name AS label,
           r.display_name || ' ' || coalesce(r.mail, r.upn, '') AS search,
           (sr.report_refresh_date - coalesce(a.last_activity_date, DATE '1900-01-01'))::numeric AS usd,
           coalesce(r.mail, r.upn) AS mail, ou.display_name AS unit,
           a.last_activity_date::text AS last, t.id IS NOT NULL AS tm
      FROM directory_roster r
      JOIN m365_seat_read sr ON NOT sr.names_hidden AND sr.report_refresh_date IS NOT NULL AND sr.licences_read_at IS NOT NULL
      LEFT JOIN teammate t ON t.entra_oid = r.oid
      LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
      LEFT JOIN m365_seat_activity a ON a.upn = r.upn
     WHERE r.assigned_sku_ids && ${seatSkus()}
       AND (a.last_activity_date IS NULL OR a.last_activity_date < sr.report_refresh_date - ${IDLE_WINDOW_DAYS - 1}::int)
       AND ${regionId === null ? sql`true` : sql`ou.region_id = ${regionId}::uuid`}`
  const page = await fetchPeoplePage(db, perPerson, req, { carryRow: true })
  return {
    people: page.rows.map((row) => {
      const d = row.detail as { label: string; mail: string | null; unit: string | null; last: string | null; tm: boolean }
      return { name: d.label, email: d.mail, unitName: d.unit, lastActivity: d.last, inTokenScope: d.tm }
    }),
    total: page.meta.total,
    matched: page.meta.matched,
    nextCursor: page.meta.nextCursor,
    checksum: page.meta.checksum ?? '0',
  }
}
