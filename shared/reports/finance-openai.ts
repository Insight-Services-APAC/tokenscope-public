// why(invariant): usd is null when OpenAI priced none of it, complete is false when it priced only part, and mayFall says that part can also fall (only the unmatched line can).
export interface FinanceOpenAiLine {
  product: string
  label: string
  usd: number | null
  complete: boolean
  mayFall?: true
}

export interface FinanceOpenAiRead {
  state: 'read'
  lines: FinanceOpenAiLine[]
  unmatched: FinanceOpenAiLine | null
  chargedFrom: string | null
  // why(invariant): charging is on, but only from a day after the window.
  chargedLater: boolean
  // why(invariant): the month, by the server's clock, until whose end these days are still read again; null once that is over.
  provisionalUntil: string | null
  unknownDays: string[]
  chargeableUsd: number | null
  chargeableComplete: boolean
}

export interface FinanceOpenAiNoBill {
  state: 'no-bill'
  plan: 'dollars' | 'credits' | 'none'
  codexUsd: number
  codexUnpriced: boolean
  // why(invariant): the bill was read for every settled day of the window and holds no cost, which is known and not a missing bill.
  readEmpty?: true
}

export type FinanceOpenAiPanel = FinanceOpenAiRead | FinanceOpenAiNoBill
