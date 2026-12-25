import type { CubeCell, CubeKey, CubeProject, SpendCube } from '../schemas/my-month'
import { kindLabel } from '../format/kind-label'
import { modelDisplay } from '../format/model-display'
import { partCents, sumCents } from './cents'
import { codexLowerBoundUsd } from './openai-surface'

export type CubeDim = 'project' | 'tool' | 'model' | 'kind' | 'person'

export const CUBE_NONE = '__none__'

export const CUBE_NONE_LABEL: Record<CubeDim, string> = {
  project: 'Without a project',
  tool: 'No tool given',
  model: 'No model given',
  kind: 'No label yet',
  person: 'Not named',
}

// why(invariant): a key left out means any; null or CUBE_NONE means the cells that have none.
export type CubeFilter = Partial<Record<CubeDim, string | null>>

export interface CubeRow {
  key: string
  label: string
  usd: number
  share: number
  series: number[]
  at_least: boolean
  ended?: true
}

export interface CubeTotal {
  usd: number
  at_least: boolean
  series: number[]
}

const AT = { project: 1, tool: 2, model: 3, kind: 4, person: 5 } as const
const DIMS = Object.keys(AT) as CubeDim[]

const listOf = (cube: SpendCube, dim: CubeDim): CubeKey[] =>
  ({ project: cube.projects, tool: cube.tools, model: cube.models, kind: cube.kinds, person: cube.people })[dim]

const keyAt = (cube: SpendCube, cell: CubeCell, dim: CubeDim): string => listOf(cube, dim)[cell[AT[dim]]]?.key ?? CUBE_NONE

function cellsOf(cube: SpendCube, filter: CubeFilter): CubeCell[] {
  const wanted = DIMS.filter((d) => filter[d] !== undefined)
  if (wanted.length === 0) return cube.cells
  return cube.cells.filter((c) => wanted.every((d) => keyAt(cube, c, d) === (filter[d] ?? CUBE_NONE)))
}

const unpricedIn = (cube: SpendCube): Set<number> => new Set(cube.unpriced_tools)

// why(invariant): usage with no price is a cell of 0, so a filter finds it by its tool; a tool listed with no cell still makes an unfiltered total, or one for that tool, a floor.
function unpricedKeys(cube: SpendCube, filter: CubeFilter): string[] {
  if (DIMS.some((d) => d !== 'tool' && filter[d] !== undefined)) return []
  return cube.unpriced_tools
    .map((i) => cube.tools[i]?.key)
    .filter((k): k is string => k !== undefined && (filter.tool === undefined || filter.tool === k))
}

// why(invariant): the points are cut against the amount shown beside them, so what a hover reads adds up to it.
function cutSeries(raw: readonly number[], totalUsd: number, floor: boolean): number[] {
  const parts = partCents(
    raw.map((usd, i) => ({ usd, i })),
    (p) => String(p.i).padStart(6, '0'),
    totalUsd,
    floor,
  )
  return parts.map((p) => p.cents / 100)
}

function addSeries(points: number, cells: readonly CubeCell[]): number[] {
  const series = new Array<number>(points).fill(0)
  for (const c of cells) if (c[0] >= 0 && c[0] < points) series[c[0]]! += c[6]
  return series
}

export function cubeTotal(cube: SpendCube, filter: CubeFilter = {}): CubeTotal {
  const cells = cellsOf(cube, filter)
  const unpriced = unpricedIn(cube)
  const atLeast = cells.some((c) => unpriced.has(c[2])) || unpricedKeys(cube, filter).length > 0
  const exact = cells.reduce((a, c) => a + c[6], 0)
  const usd = atLeast ? codexLowerBoundUsd(exact) : sumCents(cells.map((c) => c[6])) / 100
  return { usd, at_least: atLeast, series: cutSeries(addSeries(cube.points.length, cells), usd, atLeast) }
}

// why(invariant): a model id and a kind typed in any capitals read the same in every list; the cube keeps the source's own text, which moves and filters match on.
const shownLabel = (by: CubeDim, label: string): string =>
  by === 'model' ? modelDisplay(label).label : by === 'kind' ? kindLabel(label) : label

export function foldCube(cube: SpendCube, by: CubeDim, filter: CubeFilter = {}): CubeRow[] {
  const cells = cellsOf(cube, filter)
  const unpriced = unpricedIn(cube)
  const groups = new Map<string, CubeCell[]>()
  for (const c of cells) {
    const key = keyAt(cube, c, by)
    const group = groups.get(key)
    if (group) group.push(c)
    else groups.set(key, [c])
  }
  if (by === 'tool') for (const key of unpricedKeys(cube, filter)) if (!groups.has(key)) groups.set(key, [])
  const total = cubeTotal(cube, filter)
  const entries = new Map(listOf(cube, by).map((e) => [e.key, e]))
  const raw = [...groups].map(([key, group]) => ({
    key,
    group,
    usd: group.reduce((a, c) => a + c[6], 0),
    atLeast: group.some((c) => unpriced.has(c[2])) || (by === 'tool' && cube.unpriced_tools.some((i) => cube.tools[i]?.key === key)),
  }))
  return partCents(raw, (r) => r.key, total.usd, total.at_least)
    .map((r): CubeRow => {
      const usd = r.cents / 100
      const entry = entries.get(r.key) as CubeProject | undefined
      return {
        key: r.key,
        label: entry ? shownLabel(by, entry.label) : CUBE_NONE_LABEL[by],
        usd,
        share: total.usd > 0 ? usd / total.usd : 0,
        series: cutSeries(addSeries(cube.points.length, r.group), usd, total.at_least),
        at_least: r.atLeast,
        ...(entry?.ended ? { ended: true as const } : {}),
      }
    })
    .sort((a, b) => b.usd - a.usd || (a.key < b.key ? -1 : 1))
}

export interface PointStats {
  biggest: { index: number; point: string; usd: number } | null
  usual: number
}

// why(invariant): both are of settled points only; "usual" is the median of those that have spend.
export function pointStats(series: readonly number[], points: readonly string[], partial: string | null): PointStats {
  let biggest: PointStats['biggest'] = null
  series.forEach((usd, index) => {
    if (usd > 0 && points[index] !== partial && (!biggest || usd > biggest.usd)) biggest = { index, point: points[index] ?? '', usd }
  })
  const settled = series.filter((usd, i) => usd > 0 && points[i] !== partial).sort((a, b) => a - b)
  const mid = Math.floor(settled.length / 2)
  const usual = settled.length === 0 ? 0 : settled.length % 2 ? settled[mid]! : (settled[mid - 1]! + settled[mid]!) / 2
  return { biggest, usual }
}

export function coveredShares(cube: SpendCube, filter: CubeFilter = {}): { project: number; kind: number } {
  const cells = cellsOf(cube, filter)
  const total = cells.reduce((a, c) => a + c[6], 0)
  const share = (at: 1 | 4) => (total > 0 ? cells.reduce((a, c) => a + (c[at] >= 0 ? c[6] : 0), 0) / total : 0)
  return { project: share(1), kind: share(4) }
}

export interface CubeMove {
  usd: number
  tool?: string
  models?: readonly string[]
  from_day?: string
  to_day?: string
  // why(invariant): a key left out matches any, which is what a session with several projects or kinds needs; null is "none".
  from?: { project?: string | null; kind?: string | null }
  to: { project?: CubeProject | null; kind?: CubeKey | null }
}

function indexIn<T extends CubeKey>(list: T[], entry: T | null): number {
  if (!entry) return -1
  const at = list.findIndex((e) => e.key === entry.key)
  return at >= 0 ? at : list.push(entry) - 1
}

// why(invariant): a session's split over days and models is not in the cube, so its amount is taken evenly from the cells it can have come from; totals never change, and the next read replaces the estimate.
export function moveInCube(cube: SpendCube, move: CubeMove): SpendCube {
  const base: CubeFilter = {}
  if (move.tool !== undefined) base.tool = move.tool
  if (move.from?.project !== undefined) base.project = move.from.project
  if (move.from?.kind !== undefined) base.kind = move.from.kind
  const within = (c: CubeCell) => {
    const point = cube.points[c[0]] ?? ''
    return (!move.from_day || point >= move.from_day.slice(0, point.length)) && (!move.to_day || point <= move.to_day.slice(0, point.length))
  }
  const ofModel = (c: CubeCell) => {
    const model = cube.models[c[3]]
    return !!model && !!move.models?.some((m) => m === model.key || m === model.label)
  }
  const candidates = cellsOf(cube, base).filter((c) => c[6] > 0 && within(c))
  const byModel = candidates.filter(ofModel)
  const sum = (list: readonly CubeCell[]) => list.reduce((a, c) => a + c[6], 0)
  // why(invariant): model names can differ between the list and the cube, so the models narrow the cells only when they hold the whole amount.
  const matched = new Set(sum(byModel) >= move.usd - 0.01 ? byModel : candidates)
  const available = sum([...matched])
  if (available <= 0 || move.usd <= 0) return cube

  const projects = [...cube.projects]
  const kinds = [...cube.kinds]
  const project = move.to.project === undefined ? undefined : indexIn(projects, move.to.project)
  const kind = move.to.kind === undefined ? undefined : indexIn(kinds, move.to.kind)
  const fraction = Math.min(1, move.usd / available)
  const cells: CubeCell[] = []
  for (const c of cube.cells) {
    if (!matched.has(c)) {
      cells.push(c)
      continue
    }
    // why(invariant): cells are stored to six decimals, so the cut is taken in millionths and the two halves add back exactly.
    const moved = Math.round(c[6] * fraction * 1e6) / 1e6
    const left = Math.round((c[6] - moved) * 1e6) / 1e6
    if (left > 0) cells.push([c[0], c[1], c[2], c[3], c[4], c[5], left])
    if (moved > 0) cells.push([c[0], project ?? c[1], c[2], c[3], kind ?? c[4], c[5], moved])
  }
  return { ...cube, projects, kinds, cells }
}
