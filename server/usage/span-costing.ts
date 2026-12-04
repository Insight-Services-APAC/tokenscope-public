export const COST_DECIMALS = 6
export const MICROS_PER_USD = 1_000_000n

export const MAX_COST_MICROS = 99_999_999_999_999n

export const TOKEN_TYPE_PRIORITY = ['input', 'output', 'cache-read', 'cache-write'] as const

export function tokenTypePriority(tokenType: string): number {
  const i = TOKEN_TYPE_PRIORITY.indexOf(tokenType as (typeof TOKEN_TYPE_PRIORITY)[number])
  return i === -1 ? TOKEN_TYPE_PRIORITY.length : i
}

export function pickCarrierTokenType(tokenTypes: readonly string[]): string | null {
  let best: string | null = null
  for (const tt of tokenTypes) {
    if (best === null) {
      best = tt
      continue
    }
    const d = tokenTypePriority(tt) - tokenTypePriority(best)
    if (d < 0 || (d === 0 && tt < best)) best = tt
  }
  return best
}

const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d*))?$/

export function usdToMicros(value: number | string | null | undefined): bigint | null {
  if (value === null || value === undefined) return null
  let text: string
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    if (Math.abs(value) >= 1e21) return null
    text = value.toFixed(COST_DECIMALS)
  } else {
    text = value.trim()
  }
  const m = DECIMAL_RE.exec(text)
  if (!m) return null
  const negative = m[1] === '-'
  const whole = BigInt(m[2]!)
  const fracRaw = m[3] ?? ''
  const frac = (fracRaw + '0'.repeat(COST_DECIMALS)).slice(0, COST_DECIMALS)
  let micros = whole * MICROS_PER_USD + BigInt(frac)
  const nextDigit = fracRaw.charCodeAt(COST_DECIMALS)
  if (nextDigit >= 0x35 && nextDigit <= 0x39) micros += 1n
  if (micros > MAX_COST_MICROS) return null
  return negative ? -micros : micros
}

export function microsToUsd(micros: bigint): string {
  const negative = micros < 0n
  const abs = negative ? -micros : micros
  const whole = abs / MICROS_PER_USD
  const frac = (abs % MICROS_PER_USD).toString().padStart(COST_DECIMALS, '0')
  return `${negative ? '-' : ''}${whole}.${frac}`
}

export type CostingRung = 'provider' | 'rate-card' | 'skip'

export interface RungDecision {
  rung: CostingRung
  totalMicros: bigint | null
}

export function decideCostingRung(input: {
  providerCostUsd?: number | string | null
  rateCardCanPrice: boolean
}): RungDecision {
  const providerMicros = usdToMicros(input.providerCostUsd)
  if (providerMicros !== null && providerMicros > 0n) {
    return { rung: 'provider', totalMicros: providerMicros }
  }
  if (input.rateCardCanPrice) return { rung: 'rate-card', totalMicros: null }
  return { rung: 'skip', totalMicros: null }
}

export interface AllocationRow {
  key: string
  weightMicros: bigint
  rank: number
}

export interface AllocatedRow {
  key: string
  costMicros: bigint
}

export function allocateByLargestRemainder(
  totalMicros: bigint,
  rows: readonly AllocationRow[],
): AllocatedRow[] | null {
  if (rows.length === 0) return null
  if (totalMicros < 0n) return null
  let totalWeight = 0n
  for (const r of rows) {
    if (r.weightMicros < 0n) return null
    totalWeight += r.weightMicros
  }
  if (totalWeight <= 0n) return null

  const scratch = rows.map((r, index) => {
    const numerator = totalMicros * r.weightMicros
    return {
      index,
      key: r.key,
      rank: r.rank,
      base: numerator / totalWeight,
      remainder: numerator % totalWeight,
    }
  })

  let assigned = 0n
  for (const s of scratch) assigned += s.base
  let residue = totalMicros - assigned

  const order = [...scratch].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1
    if (a.rank !== b.rank) return a.rank - b.rank
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
  for (const s of order) {
    if (residue <= 0n) break
    s.base += 1n
    residue -= 1n
  }

  return scratch.map((s) => ({ key: s.key, costMicros: s.base }))
}

export interface SpanRow {
  key: string
  tokenType: string
  rateCardMicros: bigint | null
}

export type SpanCostShape = 'sliced' | 'carrier' | 'rate-card' | 'skip'

export interface SpanCostPlan {
  rung: CostingRung
  shape: SpanCostShape
  totalMicros: bigint | null
  costs: Map<string, bigint>
  carrierKey: string | null
  unknownTokenTypes: string[]
}

export function planSpanCosting(input: {
  providerCostUsd?: number | string | null
  rows: readonly SpanRow[]
}): SpanCostPlan {
  const { rows } = input
  const unknownTokenTypes = [
    ...new Set(rows.filter((r) => r.rateCardMicros === null).map((r) => r.tokenType)),
  ].sort()
  const priceable = rows.filter((r) => r.rateCardMicros !== null)
  const decision = decideCostingRung({
    providerCostUsd: input.providerCostUsd,
    rateCardCanPrice: priceable.length > 0,
  })

  if (decision.rung === 'skip' || rows.length === 0) {
    return {
      rung: 'skip',
      shape: 'skip',
      totalMicros: null,
      costs: new Map(),
      carrierKey: null,
      unknownTokenTypes,
    }
  }

  if (decision.rung === 'rate-card') {
    const costs = new Map<string, bigint>()
    for (const r of priceable) costs.set(r.key, r.rateCardMicros!)
    return {
      rung: 'rate-card',
      shape: 'rate-card',
      totalMicros: null,
      costs,
      carrierKey: null,
      unknownTokenTypes,
    }
  }

  const totalMicros = decision.totalMicros!
  const distributed = distributeProviderTotal(totalMicros, rows, unknownTokenTypes.length > 0)
  return {
    rung: 'provider',
    shape: distributed.shape,
    totalMicros,
    costs: distributed.costs,
    carrierKey: distributed.carrierKey,
    unknownTokenTypes,
  }
}

function distributeProviderTotal(
  totalMicros: bigint,
  rows: readonly SpanRow[],
  hasUnknownTokenType: boolean,
): { shape: 'sliced' | 'carrier'; costs: Map<string, bigint>; carrierKey: string | null } {
  const allocation = hasUnknownTokenType
    ?
      null
    : allocateByLargestRemainder(
        totalMicros,
        rows.map((r) => ({
          key: r.key,
          weightMicros: r.rateCardMicros!,
          rank: tokenTypePriority(r.tokenType),
        })),
      )

  if (allocation === null) {
    const carrierTokenType = pickCarrierTokenType(rows.map((r) => r.tokenType))
    const carrierRow =
      rows
        .filter((r) => r.tokenType === carrierTokenType)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))[0] ?? rows[0]!
    const costs = new Map<string, bigint>()
    for (const r of rows) costs.set(r.key, r.key === carrierRow.key ? totalMicros : 0n)
    return { shape: 'carrier', costs, carrierKey: carrierRow.key }
  }

  const costs = new Map<string, bigint>()
  for (const a of allocation) costs.set(a.key, a.costMicros)
  return { shape: 'sliced', costs, carrierKey: null }
}

export interface BookedSpan {
  bookedMicros: bigint
  writtenKeys: ReadonlySet<string>
}

export function replanAgainstBooked(
  plan: SpanCostPlan,
  rows: readonly SpanRow[],
  booked: BookedSpan,
): SpanCostPlan {
  if (plan.rung !== 'provider' || plan.totalMicros === null) return plan
  if (booked.bookedMicros === 0n && booked.writtenKeys.size === 0) return plan

  const unwritten = rows.filter((r) => !booked.writtenKeys.has(r.key))
  if (unwritten.length === 0) {
    const costs = new Map<string, bigint>()
    for (const r of rows) costs.set(r.key, 0n)
    return { ...plan, costs, carrierKey: null }
  }

  const remaining =
    plan.totalMicros > booked.bookedMicros ? plan.totalMicros - booked.bookedMicros : 0n
  const distributed = distributeProviderTotal(
    remaining,
    unwritten,
    plan.unknownTokenTypes.length > 0,
  )
  const costs = new Map(distributed.costs)
  for (const r of rows) if (!costs.has(r.key)) costs.set(r.key, 0n)
  return { ...plan, shape: distributed.shape, costs, carrierKey: distributed.carrierKey }
}

export interface CostingRungCounts {
  provider: number
  rateCard: number
  carrier: number
  skipped: number
}

export function emptyCostingRungCounts(): CostingRungCounts {
  return { provider: 0, rateCard: 0, carrier: 0, skipped: 0 }
}

export function tallySpanPlan(counts: CostingRungCounts, plan: SpanCostPlan): void {
  switch (plan.shape) {
    case 'sliced':
      counts.provider += 1
      break
    case 'carrier':
      counts.carrier += 1
      break
    case 'rate-card':
      counts.rateCard += 1
      break
    case 'skip':
      counts.skipped += 1
      break
  }
}
