import { z } from 'zod'

export const PURSUIT_OUTCOMES = ['won', 'lost', 'withdrawn', 'not-decided'] as const
export const PursuitOutcomeSchema = z.enum(PURSUIT_OUTCOMES)
export type PursuitOutcome = z.infer<typeof PursuitOutcomeSchema>

export const PursuitOutcomeBody = z.object({ pursuit_outcome: PursuitOutcomeSchema.nullable() }).strict()
export type PursuitOutcomeBody = z.infer<typeof PursuitOutcomeBody>

export const PURSUIT_OUTCOME_LABEL: Record<PursuitOutcome, string> = {
  won: 'Won',
  lost: 'Lost',
  withdrawn: 'Withdrawn',
  'not-decided': 'Not decided yet',
}

export const COST_OF_PURSUIT_ROWS = ['won', 'lost', 'withdrawn', 'open'] as const
export type CostOfPursuitKey = (typeof COST_OF_PURSUIT_ROWS)[number]

export const COST_OF_PURSUIT_LABEL: Record<CostOfPursuitKey, string> = {
  won: 'Won',
  lost: 'Lost',
  withdrawn: 'Withdrawn',
  open: 'Still open or not decided',
}

export interface CostOfPursuitRow {
  outcome: CostOfPursuitKey
  label: string
  pursuits: number
  usageUsd: number
  perPursuitUsd: number | null
}

export interface CostOfPursuit {
  yearLabel: string
  from: string
  to: string
  settledThrough: string
  rows: CostOfPursuitRow[]
  dollarsIncomplete?: string | null
  noCompletedDay?: boolean
}

// why(invariant): a pursuit with no outcome, or "not decided", lands in the open row; no pursuit is ever left out of the table.
export function outcomeRow(outcome: string | null): CostOfPursuitKey {
  return outcome === 'won' || outcome === 'lost' || outcome === 'withdrawn' ? outcome : 'open'
}

export function buildCostOfPursuit(
  projects: { outcome: string | null; usageUsd: number }[],
  frame: { yearLabel: string; from: string; to: string; settledThrough: string },
  extra: { dollarsIncomplete?: string | null; noCompletedDay?: boolean } = {},
): CostOfPursuit {
  const rows = COST_OF_PURSUIT_ROWS.map((outcome) => {
    const mine = projects.filter((p) => outcomeRow(p.outcome) === outcome)
    const usageUsd = mine.reduce((a, p) => a + p.usageUsd, 0)
    return {
      outcome,
      label: COST_OF_PURSUIT_LABEL[outcome],
      pursuits: mine.length,
      usageUsd,
      perPursuitUsd: mine.length ? usageUsd / mine.length : null,
    }
  })
  return { ...frame, rows, ...(extra.dollarsIncomplete ? { dollarsIncomplete: extra.dollarsIncomplete } : {}), ...(extra.noCompletedDay ? { noCompletedDay: true } : {}) }
}
