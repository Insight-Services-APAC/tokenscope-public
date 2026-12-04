export type WorkerRag = 'ok' | 'failing' | 'stale' | 'disabled' | 'unknown'

export type AreaStatus = 'ok' | 'problem' | 'unknown'

export interface WorkRollup {
  title: string
  status: AreaStatus
  succeeding: number
  total: number
  failing: number
  stale: number
  off: number
}

export function workRollup(workers: readonly { rag: WorkerRag }[] | null | undefined, unavailable = false): WorkRollup {
  const list = workers ?? []
  const count = (r: WorkerRag) => list.filter((w) => w.rag === r).length
  const succeeding = count('ok')
  const failing = count('failing')
  const stale = count('stale')
  const off = count('disabled')
  const total = list.length
  const title = total === 0 ? 'Scheduled work, no runs yet' : `Scheduled work, ${succeeding} of ${total} succeeding`
  const status: AreaStatus = unavailable || failing > 0 || stale > 0 ? 'problem' : total === 0 ? 'unknown' : 'ok'
  return { title, status, succeeding, total, failing, stale, off }
}

export interface WorkerCounters {
  rowsAffected: number | null
  sessionsProcessed: number | null
  newEventsSeen: number | null
  sourceCoverage: string | null
  sourceRowsReceived: number | null
  sourceRowsDropped: number | null
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function workerCountersInWords(w: WorkerCounters): string | null {
  const parts: string[] = []
  if (w.newEventsSeen !== null) parts.push(`Read ${plural(w.newEventsSeen, 'new record', 'new records')}`)
  if (w.rowsAffected !== null) parts.push(`${parts.length ? 'wrote' : 'Wrote'} ${w.rowsAffected}`)
  if (w.sessionsProcessed !== null) parts.push(`${w.sessionsProcessed} selected`)
  if (w.sourceRowsReceived !== null) {
    const dropped = w.sourceRowsDropped ? `, ${w.sourceRowsDropped} dropped` : ''
    parts.push(`source sent ${w.sourceRowsReceived}${dropped}`)
  }
  if (w.sourceCoverage !== null) parts.push(`source coverage ${w.sourceCoverage}`)
  return parts.length ? `${parts.join(', ')}.` : null
}
