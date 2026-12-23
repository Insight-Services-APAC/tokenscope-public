import { RATE_REFRESH_FACTOR, type RateRefreshHeldReason } from '../../shared/admin/rate-refresh'

export interface CardLine {
  model: string | null
  unit: string
  cost: string
  auto: boolean
}

export interface PriceChange {
  model: string
  unit: string
  old: string | null
  cost: string
}

export interface HeldPrice extends PriceChange {
  reason: RateRefreshHeldReason
}

export interface CardPlan {
  changes: PriceChange[]
  held: HeldPrice[]
  dropped: string[]
}

export type LineDecision = 'hand-set' | 'same' | 'apply' | RateRefreshHeldReason

export function decideLine(line: Pick<CardLine, 'cost' | 'auto'> | null, proposed: string): LineDecision {
  if (line && !line.auto) return 'hand-set'
  const next = Number(proposed)
  const old = line ? Number(line.cost) : null
  if (old === next) return 'same'
  if (!(next > 0)) return 'not-positive'
  if (old !== null && !(next <= old * RATE_REFRESH_FACTOR && next >= old / RATE_REFRESH_FACTOR)) return 'moved'
  return 'apply'
}

// why(invariant): a model with no line gets all its prices or none, so a held price leaves the whole model as it was; a model with any hand-set line never gains lines beside it.
export function planCard(
  lines: readonly CardLine[],
  prices: readonly { model: string; unit: string; cost: string }[],
  previousModels: ReadonlySet<string> | null,
): CardPlan {
  const plan: CardPlan = { changes: [], held: [], dropped: [] }
  const listed = new Set(prices.map((p) => p.model))
  for (const model of listed) {
    const have = lines.filter((l) => l.model === model)
    const allAuto = have.every((l) => l.auto)
    const changes: PriceChange[] = []
    const held: HeldPrice[] = []
    for (const p of prices) {
      if (p.model !== model) continue
      const line = have.find((l) => l.unit === p.unit) ?? null
      if (!line && !allAuto) continue
      const decision = decideLine(line, p.cost)
      const change: PriceChange = { model, unit: p.unit, old: line?.cost ?? null, cost: p.cost }
      if (decision === 'apply') changes.push(change)
      else if (decision === 'moved' || decision === 'not-positive') held.push({ ...change, reason: decision })
    }
    plan.held.push(...held)
    if (have.length > 0 || held.length === 0) plan.changes.push(...changes)
  }
  // why(invariant): a model is reported as dropped once, on the run it left the file, or on the first run when a shipped line was never in it.
  const autoModels = new Set(lines.flatMap((l) => (l.auto && l.model !== null ? [l.model] : [])))
  plan.dropped = [...autoModels].filter((m) => !listed.has(m) && (previousModels === null || previousModels.has(m)))
  return plan
}
