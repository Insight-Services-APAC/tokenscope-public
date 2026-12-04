import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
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

export async function recomputeSeatUnits(db: Pick<Db, 'execute'>, namesHidden: boolean): Promise<void> {
  await db.execute(sql`DELETE FROM m365_seat_unit`)
  await db.execute(sql`
    INSERT INTO m365_seat_unit (org_unit_id, region_id, seats, idle)
    SELECT t.org_unit_id, max(ou.region_id::text)::uuid, count(*)::int,
           CASE WHEN ${namesHidden} THEN NULL
                ELSE count(*) FILTER (WHERE a.last_activity_date IS NULL OR a.last_activity_date < ${idleWindowStart})::int END
      FROM directory_roster r
      LEFT JOIN teammate t ON t.entra_oid = r.oid
      LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
      LEFT JOIN m365_seat_activity a ON a.upn = r.upn
     WHERE r.assigned_sku_ids && ${seatSkus()}
     GROUP BY t.org_unit_id`)
}

export interface SeatUnitRow {
  orgUnitId: string | null
  unitName: string | null
  regionId: string | null
  seats: number
  idle: number | null
}

export async function seatUnits(db: Db, regionId: string | null): Promise<SeatUnitRow[]> {
  return [
    ...(await db.execute<{ org_unit_id: string | null; name: string | null; region_id: string | null; seats: number; idle: number | null }>(sql`
      SELECT s.org_unit_id::text AS org_unit_id, ou.display_name AS name, s.region_id::text AS region_id, s.seats, s.idle
        FROM m365_seat_unit s LEFT JOIN org_unit ou ON ou.id = s.org_unit_id
       WHERE ${regionId === null ? sql`true` : sql`s.region_id = ${regionId}::uuid`}
       ORDER BY s.seats DESC, ou.display_name NULLS LAST`)),
  ].map((r) => ({ orgUnitId: r.org_unit_id, unitName: r.name, regionId: r.region_id, seats: Number(r.seats), idle: r.idle === null ? null : Number(r.idle) }))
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
      JOIN m365_seat_read sr ON NOT sr.names_hidden AND sr.licences_read_at IS NOT NULL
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
