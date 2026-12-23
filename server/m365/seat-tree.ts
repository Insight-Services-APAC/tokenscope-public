import { sql } from 'drizzle-orm'
import type { MicrosoftSeatRow } from '../../shared/reports/microsoft-page'
import { isDefaultUnitSql } from '../db/default-unit-occupancy'
import { csvEscape } from '../utils/csv-escape'
import type { SeatUnitRow } from './seats'

export interface OrgUnitNode {
  id: string
  parentId: string | null
  name: string
  regionName: string
  isDefault: boolean
}

export interface OrgUnitRow {
  id: string
  parent_id: string | null
  name: string
  region_name: string
  is_default: boolean
}

export const ORG_UNITS = sql`
      SELECT ou.id::text AS id, ou.parent_id::text AS parent_id, ou.display_name AS name, r.display_name AS region_name,
             ${isDefaultUnitSql(sql`ou`)} AS is_default
        FROM org_unit ou JOIN region r ON r.id = ou.region_id`

export const toOrgUnitNode = (r: OrgUnitRow): OrgUnitNode => ({ id: r.id, parentId: r.parent_id, name: r.name, regionName: r.region_name, isDefault: r.is_default === true })

type Counted = Pick<SeatUnitRow, 'orgUnitId' | 'seats' | 'idle'>

const NOT_IN_TOKENSCOPE = 'Not in TokenScope yet'

const bySeats = (a: MicrosoftSeatRow, b: MicrosoftSeatRow) => b.seats - a.seats || a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
const sumSeats = (rows: readonly { seats: number }[]) => rows.reduce((a, r) => a + r.seats, 0)
const sumIdle = (rows: readonly { idle: number | null }[]) => rows.reduce<number | null>((a, r) => (a === null || r.idle === null ? null : a + r.idle), 0)

// why(invariant): every seat lands in exactly one top row, so the rows add up to the total. A unit is top-level when it sits directly under its region's default unit or under nothing; people held by a default unit itself, and people with no unit, get rows of their own.
export function seatTree(units: readonly OrgUnitNode[], counts: readonly Counted[], usdPerSeat: number | null): MicrosoftSeatRow[] {
  const byId = new Map(units.map((u) => [u.id, u]))
  const own = new Map<string, Counted>()
  const loose: Counted[] = []
  for (const c of counts) {
    if (c.orgUnitId !== null && byId.has(c.orgUnitId)) own.set(c.orgUnitId, c)
    else loose.push(c)
  }
  const childrenOf = new Map<string, OrgUnitNode[]>()
  const tops: OrgUnitNode[] = []
  for (const u of units) {
    if (u.isDefault) continue
    const parent = u.parentId === null ? undefined : byId.get(u.parentId)
    if (!parent || parent.isDefault) tops.push(u)
    else {
      const siblings = childrenOf.get(parent.id)
      if (siblings) siblings.push(u)
      else childrenOf.set(parent.id, [u])
    }
  }

  const row = (key: string, kind: MicrosoftSeatRow['kind'], name: string, held: readonly { seats: number; idle: number | null }[], children: MicrosoftSeatRow[] = []): MicrosoftSeatRow => {
    const seats = sumSeats(held)
    const idle = sumIdle(held)
    return {
      key,
      kind,
      name,
      seats,
      active: idle === null ? null : seats - idle,
      idle,
      idleMonthlyUsd: idle === null || usdPerSeat === null ? null : idle * usdPerSeat,
      children,
    }
  }
  const present = (rows: (MicrosoftSeatRow | null)[]) => rows.filter((r): r is MicrosoftSeatRow => r !== null).sort(bySeats)

  const build = (u: OrgUnitNode): MicrosoftSeatRow | null => {
    const held = own.get(u.id)
    const subs = present((childrenOf.get(u.id) ?? []).map(build))
    if (!subs.length) return held ? row(u.id, 'unit', u.name, [held]) : null
    if (held) subs.push(row(`direct:${u.id}`, 'direct', `Directly in ${u.name}`, [held]))
    return row(u.id, 'unit', u.name, subs, subs)
  }

  const topRows = present(tops.map(build))
  const named = new Map<string, number>()
  for (const r of topRows) named.set(r.name, (named.get(r.name) ?? 0) + 1)

  // why(invariant): two regions may each have a unit of the same name, so a name shown more than once says its region.
  return [
    ...present(topRows.map((r) => (named.get(r.name)! > 1 ? { ...r, name: `${r.name}, ${byId.get(r.key)!.regionName}` } : r))),
    ...present(units.filter((u) => u.isDefault).map((u) => (own.has(u.id) ? row(u.id, 'default', `${u.name}, ${u.regionName}`, [own.get(u.id)!]) : null))),
    ...(loose.length ? [row('none', 'none', NOT_IN_TOKENSCOPE, loose)] : []),
  ]
}

// why(invariant): a row with sub-units is their sum, so `level` tells a spreadsheet which rows to add up; an unknown count is empty, never 0.
export function seatsCsv(rows: readonly MicrosoftSeatRow[]): string {
  const lines = ['level,business_unit,under,seats,active,idle,idle_usd_per_month']
  const add = (r: MicrosoftSeatRow, level: number, under: string) => {
    lines.push([level, csvEscape(r.name), csvEscape(under), r.seats, r.active ?? '', r.idle ?? '', r.idleMonthlyUsd === null ? '' : r.idleMonthlyUsd.toFixed(2)].join(','))
    for (const c of r.children) add(c, level + 1, r.name)
  }
  for (const r of rows) add(r, 1, '')
  return lines.join('\n') + '\n'
}
