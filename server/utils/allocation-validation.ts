import { z } from 'zod'

export const BudgetUsdSchema = z
  .string()
  .regex(
    /^\d{1,12}(\.\d{1,2})?$/,
    'budget_usd must be a positive USD amount with at most 2 decimals and at most 12 integer digits',
  )

export const MAX_TOPUP_USD = 1_000_000

export const TopUpBudgetUsdSchema = BudgetUsdSchema.refine(
  (v) => {
    const [int = '', frac = ''] = v.split('.')
    const n = Number(int)
    return n < MAX_TOPUP_USD || (n === MAX_TOPUP_USD && /^0*$/.test(frac))
  },
  { message: `budget_usd for a top-up must be at most ${MAX_TOPUP_USD} USD` },
)

const RANGE_RE = /^\[([^,]+),([^)]+)\)$/
const OPEN_RANGE_RE = /^\[([^,]+),([^)]*)\)$/

export function parseBound(raw: string): Date | null {
  const cleaned = raw.trim().replace(/^"+|"+$/g, '')
  if (!cleaned) return null
  const normalised = cleaned.replace(/(\d{2}:\d{2}:\d{2})([+-]\d{2})$/, '$1$2:00')
  const d = new Date(normalised)
  return Number.isNaN(d.getTime()) ? null : d
}

const rangeSchema = (re: RegExp) => z.string().superRefine((value, ctx) => {
  const m = re.exec(value)
  if (!m) {
    ctx.addIssue({ code: 'custom', message: 'effective must be a tstzrange like [from,to)' })
    return
  }
  const lower = parseBound(m[1]!)
  const open = m[2] === ''
  const upper = open ? null : parseBound(m[2]!)
  if (!lower || (!open && !upper)) {
    ctx.addIssue({ code: 'custom', message: 'effective bounds must be parseable timestamps' })
    return
  }
  if (upper && lower.getTime() >= upper.getTime()) {
    ctx.addIssue({ code: 'custom', message: 'effective lower bound must be before the upper bound' })
  }
})

export const EffectiveRangeSchema = rangeSchema(RANGE_RE)
export const OpenEndRangeSchema = rangeSchema(OPEN_RANGE_RE)

export function parseTstzrangeText(text: string | null | undefined): {
  from: string | null
  to: string | null
} {
  if (!text) return { from: null, to: null }
  const m = /^[[(]([^,]*),([^)\]]*)[)\]]$/.exec(text.trim())
  if (!m) return { from: null, to: null }
  const from = parseBound(m[1]!)
  const to = parseBound(m[2]!)
  return { from: from ? from.toISOString() : null, to: to ? to.toISOString() : null }
}

export const MAX_LIVE_TOPUPS_PER_PROJECT = 50
export const TOPUP_CAP_RECENT_DAYS = 30
