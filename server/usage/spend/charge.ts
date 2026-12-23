import { BILL_PROVIDERS, type BillProvider } from '../../../shared/usage/provider-capabilities'
import type { ChargeGap } from '../../../shared/usage/charge-gap'

// why(invariant): one amount of a bill that may hold lines the provider gave no price for. usd is null when none of it is known, never 0; complete is false when the known part is not all of it.
export interface Charge {
  usd: number | null
  complete: boolean
  // why(provider): there only when it is not 0, so amounts added together cancel: a person without a price counts up, and the remainder of a day whose total is known counts the same down.
  unpriced?: number
  // why(invariant): there only beside `unpriced`: part of the amount also belongs to a day with no known total, which nothing cancels.
  open?: true
}

function known(usd: number, priced: boolean, unpriced = 0): Charge {
  const complete = priced && unpriced === 0
  return {
    usd: !complete && usd === 0 ? null : usd,
    complete,
    ...(unpriced === 0 ? {} : { unpriced, ...(priced ? {} : { open: true as const }) }),
  }
}

const pricedOf = (c: Charge | undefined): boolean => c === undefined || c.complete || (c.unpriced !== undefined && !c.open)

// why(invariant): reads `usd`, `priced` and `unpriced` of billRowsSql, or their SUM, bool_and and SUM. No row at all is a known $0.
export function chargeOf(
  usd: string | number | null | undefined,
  priced: boolean | null | undefined,
  unpriced: string | number | null | undefined,
): Charge {
  return known(Number(usd ?? 0), priced !== false, Number(unpriced ?? 0))
}

// why(invariant): for a rolled-up row, whose complete also says a bill is still settling: only a provider that can leave a line without a price turns it into a floor.
export function billCharge(provider: BillProvider, usd: number, complete: boolean, unpriced = 0): Charge {
  return BILL_PROVIDERS[provider].unpricedLines ? known(usd, complete, unpriced) : known(usd, true)
}

export function addCharges(...parts: readonly (Charge | undefined)[]): Charge {
  return known(
    parts.reduce((a, p) => a + (p?.usd ?? 0), 0),
    parts.every(pricedOf),
    parts.reduce((a, p) => a + (p?.unpriced ?? 0), 0),
  )
}

export const knownCharge = (usd: number): Charge => ({ usd, complete: true })

// why(invariant): below 0 the amount holds the remainder and not the people it is worked from, so it may still fall.
export function chargeGap(c: Charge | undefined): ChargeGap | undefined {
  if (c?.complete !== false) return undefined
  return (c.unpriced ?? 0) < 0 ? 'may-fall' : true
}

// why(invariant): present only when there is a gap, so an answer with every price is unchanged.
export function incompleteFlag(c: Charge | undefined): { chargeIncomplete?: ChargeGap } {
  const gap = chargeGap(c)
  return gap ? { chargeIncomplete: gap } : {}
}

export const UNKNOWN_CHARGE = 'unknown'

export const chargeCsv = (usd: number | null): string => (usd === null ? UNKNOWN_CHARGE : usd.toFixed(2))
