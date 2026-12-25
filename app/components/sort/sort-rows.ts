import type { SessionRef, SortGroup } from '#shared/schemas/my-month'

export type SortAxisView = 'project' | 'kind' | 'check'

export interface SortRow {
  key: string
  group: SortGroup
  // why(invariant): null is "not touched", so the suggestion shows; a choice survives a re-read and a failure.
  choice: string | null
  busy: boolean
  progress: string
  done: string | null
  follows: boolean
  changed: SessionRef[]
  note: string
  error: string
  open: boolean
  // why(invariant): a group dropped from the list stays where it is while the person is looking inside it.
  gone: boolean
}

const newRow = (group: SortGroup): SortRow => ({
  key: group.key, group, choice: null, busy: false, progress: '', done: null, follows: false, changed: [], note: '', error: '', open: false, gone: false,
})

// why(invariant): a list read again keeps each row in its place: an answered one stays for its Undo, an emptied one goes, a new one goes last.
export function mergeRows(rows: readonly SortRow[], groups: readonly SortGroup[]): SortRow[] {
  const next = new Map(groups.map((g) => [g.key, g]))
  const kept: SortRow[] = []
  for (const row of rows) {
    const group = next.get(row.key)
    next.delete(row.key)
    if (group) kept.push(Object.assign(row, row.done === null && !row.busy ? { group, gone: false } : { gone: false }))
    else if (row.done !== null || row.busy || row.changed.length || row.error) kept.push(row)
    else if (row.open) kept.push(Object.assign(row, { gone: true }))
  }
  return [...kept, ...[...next.values()].map(newRow)]
}
