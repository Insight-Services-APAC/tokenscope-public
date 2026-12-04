import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  MANAGER_GROUPS_SHOWN,
  PLACEMENT_VERDICTS,
  type PlacementCheckResponse,
  type PlacementCheckRow,
} from '../../shared/placement/placement-check'
import {
  DEFAULT_PLACEMENT_FILTERS,
  comparePlacementRows,
  filterPlacementRows,
  groupNeedsOwnerByManager,
  placementHomeText,
  placementRegionOptions,
  placementRowMatchesSearch,
  placementUnitOptions,
  unknownHomeFilters,
  placementFiltersFromQuery,
  type PlacementFilters,
} from '../../shared/placement/placement-check-filter'
import type { PeoplePageMeta } from '../../shared/reports/types'
import { PEOPLE_FIRST_PAGE, PEOPLE_PAGE } from '../reporting/engine/people-page'

export interface PlacementCursor {
  usd: string
  email: string
  id: string
  list: string
}

const CursorTuple = z.tuple([
  z.string().regex(/^-?\d{1,14}\.\d{6}$/),
  z.string().max(400),
  z.string().uuid(),
  z.string().regex(/^[0-9a-f]{16}$/),
])

export function encodePlacementCursor(c: PlacementCursor): string {
  return Buffer.from(JSON.stringify([c.usd, c.email, c.id, c.list]), 'utf8').toString('base64url')
}

export function placementListKey(filters: PlacementFilters, q: string | null): string {
  const f = [filters.verdict, filters.currentRegion, filters.derivedRegion, filters.currentUnit, filters.derivedUnit]
  return createHash('sha256').update(JSON.stringify([f, q ?? ''])).digest('hex').slice(0, 16)
}

export function decodePlacementCursor(raw: string): PlacementCursor | null {
  try {
    const parsed = CursorTuple.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    return parsed.success ? { usd: parsed.data[0], email: parsed.data[1], id: parsed.data[2], list: parsed.data[3] } : null
  } catch {
    return null
  }
}

const cursorOf = (r: PlacementCheckRow, list: string): PlacementCursor => ({ usd: r.spend30d.toFixed(6), email: r.email, id: r.teammateId, list })

function afterCursor(rows: readonly PlacementCheckRow[], c: PlacementCursor): number {
  const at = { spend30d: Number(c.usd), email: c.email, teammateId: c.id } as PlacementCheckRow
  const i = rows.findIndex((r) => comparePlacementRows(r, at) > 0)
  return i === -1 ? rows.length : i
}

function listChecksum(rows: readonly PlacementCheckRow[]): string {
  const h = createHash('sha256')
  for (const r of rows) h.update(`${r.teammateId}:${r.verdict}:${r.spend30d.toFixed(6)};`)
  return h.digest('hex').slice(0, 16)
}

export interface PlacementCheckView {
  filters: PlacementFilters
  q: string | null
  limit: number
  after: PlacementCursor | null
}

export const PLACEMENT_FIRST_VIEW: PlacementCheckView = { filters: DEFAULT_PLACEMENT_FILTERS, q: null, limit: PEOPLE_FIRST_PAGE, after: null }

export function placementViewFromQuery(query: Record<string, unknown> & { limit?: number; after?: string; q?: string }): PlacementCheckView | null {
  const after = query.after ? decodePlacementCursor(query.after) : null
  if (query.after && !after) return null
  const q = query.q?.trim() ?? ''
  const filters = placementFiltersFromQuery(query)
  if (after && after.list !== placementListKey(filters, q.length > 0 ? q : null)) return null
  return {
    filters,
    q: q.length > 0 ? q : null,
    limit: Math.min(query.limit ?? PEOPLE_FIRST_PAGE, PEOPLE_PAGE),
    after,
  }
}

export type PlacementCheckHead = Pick<PlacementCheckResponse, 'cycle' | 'remaining' | 'failedThisCycle' | 'evidenceAge'>

export function buildPlacementCheckPage(
  head: PlacementCheckHead,
  everyone: readonly PlacementCheckRow[],
  view: PlacementCheckView,
): PlacementCheckResponse {
  const rows = [...everyone].sort(comparePlacementRows)

  const summary = PLACEMENT_VERDICTS.map((verdict) => {
    const of = rows.filter((r) => r.verdict === verdict)
    return { verdict, count: of.length, spend30d: of.reduce((s, r) => s + r.spend30d, 0) }
  })

  const filtered = filterPlacementRows(rows, view.filters)
  const matched = view.q ? filtered.filter((r) => placementRowMatchesSearch(r, view.q!)) : filtered
  const start = view.after ? afterCursor(matched, view.after) : 0
  const page = matched.slice(start, start + view.limit)
  const end = start + page.length
  const totalUsd = filtered.reduce((s, r) => s + r.spend30d, 0)
  const throughPage = matched.slice(0, end).reduce((s, r) => s + r.spend30d, 0)
  const people: PeoplePageMeta = {
    total: filtered.length,
    totalUsd,
    matched: matched.length,
    restUsd: view.q ? null : Math.max(0, totalUsd - throughPage),
    nextCursor: end < matched.length && page.length > 0 ? encodePlacementCursor(cursorOf(page[page.length - 1]!, placementListKey(view.filters, view.q))) : null,
    checksum: listChecksum(matched),
  }

  const groups = groupNeedsOwnerByManager(rows, placementHomeText)
  const shown = groups.slice(0, MANAGER_GROUPS_SHOWN)
  const hidden = groups.slice(MANAGER_GROUPS_SHOWN)
  return {
    ...head,
    summary,
    rows: page,
    people,
    options: {
      currentRegions: placementRegionOptions(rows, 'current'),
      derivedRegions: placementRegionOptions(rows, 'derived'),
      currentUnits: placementUnitOptions(rows, 'current'),
      derivedUnits: placementUnitOptions(rows, 'derived'),
    },
    unknownFilters: unknownHomeFilters(view.filters, rows),
    managerGroups: shown,
    moreManagers: { groups: hidden.length, people: hidden.reduce((n, g) => n + g.count, 0) },
    needsOwnerCount: groups.reduce((n, g) => n + g.count, 0),
  }
}
