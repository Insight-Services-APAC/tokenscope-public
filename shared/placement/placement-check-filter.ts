import {
  APPLICABLE_VERDICTS,
  PLACEMENT_VERDICTS,
  type PlacementApplyRow,
  type PlacementCheckRow,
  type PlacementHome,
  type PlacementVerdict,
} from './placement-check'
import { BU_LABEL } from '../reports/vocabulary'

export type VerdictFilter = 'not-ok' | 'all' | PlacementVerdict

export const NO_UNIT = 'none'

export interface PlacementFilters {
  verdict: VerdictFilter
  currentRegion: string
  derivedRegion: string
  currentUnit: string
  derivedUnit: string
}

export const DEFAULT_PLACEMENT_FILTERS: PlacementFilters = { verdict: 'not-ok', currentRegion: '', derivedRegion: '', currentUnit: '', derivedUnit: '' }

export function placementFiltersFromQuery(query: Record<string, unknown>): PlacementFilters {
  const str = (k: string) => (typeof query[k] === 'string' ? (query[k] as string) : '')
  const verdict = str('verdict')
  const known = verdict === 'all' || (PLACEMENT_VERDICTS as readonly string[]).includes(verdict)
  return {
    verdict: known ? (verdict as VerdictFilter) : DEFAULT_PLACEMENT_FILTERS.verdict,
    currentRegion: str('current'),
    derivedRegion: str('derived'),
    currentUnit: str('currentUnit'),
    derivedUnit: str('derivedUnit'),
  }
}

export function placementFiltersToQuery(f: PlacementFilters): Record<string, string> {
  const q: Record<string, string> = { verdict: f.verdict }
  if (f.currentRegion) q.current = f.currentRegion
  if (f.derivedRegion) q.derived = f.derivedRegion
  if (f.currentUnit) q.currentUnit = f.currentUnit
  if (f.derivedUnit) q.derivedUnit = f.derivedUnit
  return q
}

type Side = 'current' | 'derived'

function unitMatches(h: PlacementHome, unit: string): boolean {
  return !unit || (unit === NO_UNIT ? h.orgUnitId === null : h.orgUnitId === unit)
}

export type HomeFilterKey = 'currentRegion' | 'derivedRegion' | 'currentUnit' | 'derivedUnit'

export function unknownHomeFilters(f: PlacementFilters, rows: readonly PlacementCheckRow[]): HomeFilterKey[] {
  if (rows.length === 0) return []
  const knownRegion = (side: Side, id: string) => !id || rows.some((r) => r[side].regionId === id)
  const knownUnit = (side: Side, unit: string) => rows.some((r) => unitMatches(r[side], unit))
  const unknown: HomeFilterKey[] = []
  if (!knownRegion('current', f.currentRegion)) unknown.push('currentRegion')
  if (!knownRegion('derived', f.derivedRegion)) unknown.push('derivedRegion')
  if (!knownUnit('current', f.currentUnit)) unknown.push('currentUnit')
  if (!knownUnit('derived', f.derivedUnit)) unknown.push('derivedUnit')
  return unknown
}

export function comparePlacementRows(a: PlacementCheckRow, b: PlacementCheckRow): number {
  return b.spend30d - a.spend30d || a.email.localeCompare(b.email, 'en') || (a.teammateId < b.teammateId ? -1 : a.teammateId > b.teammateId ? 1 : 0)
}

export function filterPlacementRows(rows: readonly PlacementCheckRow[], f: PlacementFilters): PlacementCheckRow[] {
  return rows
    .filter((r) => {
      if (f.verdict === 'not-ok' ? r.verdict === 'ok' : f.verdict !== 'all' && r.verdict !== f.verdict) return false
      if (f.currentRegion && r.current.regionId !== f.currentRegion) return false
      if (f.derivedRegion && r.derived.regionId !== f.derivedRegion) return false
      if (!unitMatches(r.current, f.currentUnit)) return false
      if (!unitMatches(r.derived, f.derivedUnit)) return false
      return true
    })
    .sort(comparePlacementRows)
}

export function placementRowMatchesSearch(r: Pick<PlacementCheckRow, 'name' | 'email'>, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  return r.email.toLowerCase().includes(needle) || (r.name ?? '').toLowerCase().includes(needle)
}

export interface PlacementOption {
  id: string
  name: string
}

export function placementRegionOptions(rows: readonly PlacementCheckRow[], side: Side): PlacementOption[] {
  const seen = new Map<string, string>()
  for (const r of rows) {
    const h = r[side]
    if (h.regionId && !seen.has(h.regionId)) seen.set(h.regionId, h.regionName ?? h.regionId)
  }
  return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'en'))
}

export function placementUnitOptions(rows: readonly PlacementCheckRow[], side: Side): PlacementOption[] {
  const seen = new Map<string, string>()
  let none = false
  for (const r of rows) {
    const h = r[side]
    if (h.orgUnitId === null) none = true
    else if (!seen.has(h.orgUnitId)) seen.set(h.orgUnitId, `${h.regionName ?? 'Unknown region'} · ${h.orgUnitName ?? h.orgUnitId}`)
  }
  const units = [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'en'))
  return none ? [{ id: NO_UNIT, name: `No ${BU_LABEL}` }, ...units] : units
}

export function isPlacementApplicable(row: Pick<PlacementApplyRow, 'verdict' | 'derived'>): boolean {
  return (APPLICABLE_VERDICTS as readonly string[]).includes(row.verdict) && row.derived.regionId != null
}

export const MANAGER_GROUP_NAMES = 10

export interface ManagerGroup {
  oid: string | null
  name: string
  above: string | null
  count: number
  spend30d: number
  people: Array<{ teammateId: string; label: string; currentText: string }>
}

export function groupNeedsOwnerByManager(
  rows: readonly PlacementCheckRow[],
  homeText: (h: PlacementHome) => string,
): ManagerGroup[] {
  const groups = new Map<string, ManagerGroup & { all: PlacementCheckRow[] }>()
  for (const r of rows) {
    if (r.verdict !== 'needs-owner') continue
    const mgr = r.why.chain[1]
    const key = mgr?.oid ?? ''
    let g = groups.get(key)
    if (!g) {
      const above = r.why.chain[2]
      g = {
        oid: mgr?.oid ?? null,
        name: mgr ? (mgr.name ?? mgr.email ?? mgr.oid) : 'No manager above them',
        above: above ? (above.name ?? above.email ?? above.oid) : null,
        count: 0,
        spend30d: 0,
        people: [],
        all: [],
      }
      groups.set(key, g)
    }
    g.count++
    g.spend30d += r.spend30d
    g.all.push(r)
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count || b.spend30d - a.spend30d)
    .map(({ all, ...g }) => ({
      ...g,
      people: [...all]
        .sort(comparePlacementRows)
        .slice(0, MANAGER_GROUP_NAMES)
        .map((p) => ({ teammateId: p.teammateId, label: p.name ?? p.email, currentText: homeText(p.current) })),
    }))
}

export function placementHomeText(home: PlacementHome): string {
  if (!home.regionId) return 'Nothing derived'
  const region = home.regionName ?? 'Unknown region'
  if (home.onHolding) return `${region} · Unplaced`
  return `${region} · ${home.orgUnitName ?? `no ${BU_LABEL}`}`
}

export interface PlacementGroupKey {
  verdict: PlacementVerdict
  from: { regionId: string | null; orgUnitId: string | null }
  to: { regionId: string | null; orgUnitId: string | null }
}

export function rowMatchesGroup(r: PlacementApplyRow, g: PlacementGroupKey): boolean {
  return groupKeyText(g) === rowGroupKeyText(r)
}

function groupKeyText(g: PlacementGroupKey): string {
  return JSON.stringify([g.verdict, g.from.regionId, g.from.orgUnitId, g.to.regionId, g.to.orgUnitId])
}
function rowGroupKeyText(r: PlacementApplyRow): string {
  return JSON.stringify([r.verdict, r.current.regionId, r.current.orgUnitId, r.derived.regionId, r.derived.orgUnitId])
}

export function rowsInGroups<R extends PlacementApplyRow>(rows: readonly R[], groups: readonly PlacementGroupKey[]): R[] {
  const keys = new Set(groups.map(groupKeyText))
  return rows.filter((r) => isPlacementApplicable(r) && r.verdict !== 'manual' && keys.has(rowGroupKeyText(r)))
}

export function rowsToApply<R extends PlacementApplyRow>(
  rows: readonly R[],
  groups: readonly PlacementGroupKey[],
  manualTicked: ReadonlySet<string>,
): R[] {
  const manual = rows.filter((r) => r.verdict === 'manual' && isPlacementApplicable(r) && manualTicked.has(r.teammateId))
  return [...rowsInGroups(rows, groups), ...manual]
}
