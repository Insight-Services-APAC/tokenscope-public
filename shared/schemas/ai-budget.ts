import { z } from 'zod'

export const BUDGET_TOOLS = [
  { key: 'anthropic', label: 'Claude', preview: null },
  { key: 'github', label: 'GitHub Copilot', preview: null },
  { key: 'microsoft', label: 'Microsoft 365 Copilot', preview: 'm365-copilot' },
] as const

export type BudgetToolKey = (typeof BUDGET_TOOLS)[number]['key']

export const BUDGET_TOOL_KEYS = BUDGET_TOOLS.map((t) => t.key) as [BudgetToolKey, ...BudgetToolKey[]]

export const BUDGET_MIN_YEAR = 2020
export const BUDGET_MAX_YEAR = 2100

const Cents = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'amount must be USD with at most 2 decimals')

const Year = z.number().int().min(BUDGET_MIN_YEAR).max(BUDGET_MAX_YEAR)

export const BudgetYearQuery = z.object({
  year: z.coerce.number().int().min(BUDGET_MIN_YEAR).max(BUDGET_MAX_YEAR).optional(),
})

const Split = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('even'), year_usd: Cents }),
  z.object({ mode: z.literal('months'), months_usd: z.array(Cents.nullable()).length(12) }),
])

const yearAndSplit = { year: Year, split: Split }

export const BudgetYearPut = z.discriminatedUnion('level', [
  z.strictObject({ level: z.literal('company'), ...yearAndSplit }),
  z.strictObject({ level: z.literal('tool'), tool: z.enum(BUDGET_TOOL_KEYS), ...yearAndSplit }),
  z.strictObject({ level: z.literal('unit'), unit_id: z.string().uuid(), ...yearAndSplit }),
])

export type BudgetYearPutBody = z.infer<typeof BudgetYearPut>

export function toCents(usd: string): number {
  const [int = '0', frac = ''] = usd.split('.')
  return Number(int) * 100 + Number(frac.padEnd(2, '0'))
}

export function fromCents(cents: number): string {
  const whole = Math.floor(cents / 100)
  return `${whole}.${String(cents % 100).padStart(2, '0')}`
}

export function splitYearEvenly(yearUsd: string): string[] {
  const total = toCents(yearUsd)
  let month = Math.round(total / 12)
  if (total - month * 11 < 0) month = Math.floor(total / 12)
  const out = Array.from({ length: 11 }, () => month)
  out.push(total - month * 11)
  return out.map(fromCents)
}

export function monthRange(year: number, month: number): string {
  const nextYear = month === 12 ? year + 1 : year
  const next = month === 12 ? 1 : month + 1
  const pad = (n: number) => String(n).padStart(2, '0')
  return `[${year}-${pad(month)}-01T00:00:00Z,${nextYear}-${pad(next)}-01T00:00:00Z)`
}

export function yearRange(year: number): string {
  return `[${year}-01-01T00:00:00Z,${year + 1}-01-01T00:00:00Z)`
}
