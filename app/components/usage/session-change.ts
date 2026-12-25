import { cubeMove, type Label } from './my-usage'
import type { CubeMove } from '#shared/usage/cube'
import type { MySessionRow } from '#shared/schemas/my-month'

export interface ChangeSet {
  // why(invariant): a key left out leaves that label alone; null takes it off.
  project?: { id: string; code: string; name: string } | null
  kind?: Label | null
  checked?: true
}

export function withChange(row: MySessionRow, set: ChangeSet): MySessionRow {
  const next: MySessionRow = { ...row }
  if (set.project !== undefined) {
    next.project = set.project
    next.project_by = 'person'
    delete next.several_projects
  }
  if (set.kind !== undefined) {
    next.kind = set.kind
    next.kind_by = set.kind ? 'person' : null
    delete next.several_kinds
  }
  // why(invariant): a check is of the exact labels, so changing one takes it off unless the change is itself a check.
  if (set.checked) next.checked = true
  else if (set.project !== undefined || set.kind !== undefined) next.checked = false
  return next
}

// why(invariant): what an undo puts back is the labels, not the row's amounts.
export function restoreRow(now: MySessionRow, before: MySessionRow): MySessionRow {
  const next: MySessionRow = { ...before, month_usd: now.month_usd, full_usd: now.full_usd }
  return next
}

const noProject = (r: MySessionRow) => (r.project === null ? 1 : 0)
const noKind = (r: MySessionRow) => (r.kind === null ? 1 : 0)
const mine = (r: MySessionRow) => (r.checked || r.project_by === 'person' || r.kind_by === 'person' ? 1 : 0)

export function moveDeltas(before: MySessionRow, after: MySessionRow): { move: CubeMove | null; counts: { no_project: number; no_kind: number; mine: number } } {
  const move = cubeMove(before, after)
  return {
    move: Object.keys(move.to).length ? move : null,
    counts: { no_project: noProject(after) - noProject(before), no_kind: noKind(after) - noKind(before), mine: mine(after) - mine(before) },
  }
}
