// why(invariant): the budget line is replayed forward from each pool allocation's own creation link and audited updates, never rebuilt backwards from today's budget and never by matching states, so an ended, later, extended or identical range cannot skew another level.
import type { OutlookBudgetChange } from '../../shared/schemas/project-outlook'

const DAY_MS = 86_400_000

export interface BudgetState {
  amountUsd: number
  from: string | null
  to: string | null
}

export interface BudgetWho {
  viaRequest: boolean
  askedBy: string | null
  approvedBy: string | null
}

export interface PoolAllocationHistory {
  id: string
  kind: 'baseline' | 'top-up'
  initial: BudgetState
  addedAt: string | null
  addedBy: BudgetWho | null
  updates: { at: string; approvedBy: string | null; state: BudgetState }[]
}

export interface PoolAllocationRow {
  id: string
  kind: 'baseline' | 'top-up'
  amountUsd: number
  from: string | null
  to: string | null
  createdAt: string
  createdEventId: string | null
}

export interface AllocationUpdatedEvent {
  allocationId: string
  at: string
  approvedBy: string | null
  before: BudgetState
  after: BudgetState
}

const ms = (iso: string | null, open: number): number => (iso === null ? open : Date.parse(iso))

// why(invariant): a row counts from created_at only when it names its creating event; a NULL link is a row whose beginning is not known, so it counts over its range and names nobody as having asked.
export function buildBudgetHistory(rows: readonly PoolAllocationRow[], updated: readonly AllocationUpdatedEvent[], creators: ReadonlyMap<string, BudgetWho>): PoolAllocationHistory[] {
  return rows.map((row) => {
    const mine = updated.filter((u) => u.allocationId === row.id).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const known = row.createdEventId !== null
    return {
      id: row.id,
      kind: row.kind,
      initial: mine[0] ? mine[0].before : { amountUsd: row.amountUsd, from: row.from, to: row.to },
      addedAt: known ? row.createdAt : null,
      addedBy: known ? (creators.get(row.createdEventId!) ?? null) : null,
      updates: mine.map((u) => ({ at: u.at, approvedBy: u.approvedBy, state: u.after })),
    }
  })
}

function stateAt(h: PoolAllocationHistory, t: number): BudgetState | null {
  if (h.addedAt !== null && t < Date.parse(h.addedAt)) return null
  let s = h.initial
  for (const u of h.updates) if (Date.parse(u.at) <= t) s = u.state
  return s
}

const levelAt = (hs: readonly PoolAllocationHistory[], t: number): number => {
  let n = 0
  for (const h of hs) {
    const s = stateAt(h, t)
    if (s && t >= ms(s.from, -Infinity) && t < ms(s.to, Infinity)) n += s.amountUsd
  }
  return n
}

export interface ReplayFrame {
  from: string
  to: string
}

export interface ReplayLabels {
  dayWords: (day: string) => string
  money: (n: number) => string
  dayDiff: (a: string, b: string) => number
}

export function replayBudget(hs: readonly PoolAllocationHistory[], frame: ReplayFrame, labels: ReplayLabels): { startUsd: number; changes: OutlookBudgetChange[] } {
  const start = Date.parse(`${frame.from}T00:00:00Z`)
  const end = Date.parse(`${frame.to}T00:00:00Z`) + DAY_MS
  const instants = new Set<number>()
  const add = (iso: string | null) => {
    if (iso === null) return
    const t = Date.parse(iso)
    if (t > start && t < end) instants.add(t)
  }
  for (const h of hs) {
    add(h.addedAt)
    for (const s of [h.initial, ...h.updates.map((u) => u.state)]) {
      add(s.from)
      add(s.to)
    }
    for (const u of h.updates) add(u.at)
  }
  const startUsd = levelAt(hs, start)
  let prev = startUsd
  const changes: OutlookBudgetChange[] = []
  for (const t of [...instants].sort((a, b) => a - b)) {
    const level = levelAt(hs, t)
    const delta = level - prev
    prev = level
    if (Math.abs(delta) < 0.005) continue
    const day = new Date(t).toISOString().slice(0, 10)
    const born = hs.find((h) => h.addedAt !== null && Date.parse(h.addedAt) === t)
    const edited = hs.flatMap((h) => h.updates).find((u) => Date.parse(u.at) === t)
    const kind: OutlookBudgetChange['kind'] = born ? (born.kind === 'top-up' ? 'top-up' : 'edit') : edited ? 'edit' : delta < 0 ? 'ended' : 'started'
    const request = born?.addedBy?.viaRequest === true
    changes.push({
      day,
      x: labels.dayDiff(frame.from, day),
      label: labels.dayWords(day),
      amount_usd: labels.money(delta),
      budget_after_usd: labels.money(level),
      kind,
      via: request ? 'request' : 'direct',
      asked_by: request ? (born?.addedBy?.askedBy ?? null) : null,
      approved_by: born ? (born.addedBy?.approvedBy ?? null) : edited ? edited.approvedBy : null,
    })
  }
  return { startUsd: Number(startUsd.toFixed(2)), changes }
}
