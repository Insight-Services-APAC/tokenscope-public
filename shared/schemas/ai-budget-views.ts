import { z } from 'zod'
import { BUDGET_MAX_YEAR, BUDGET_MIN_YEAR, BUDGET_TOOL_KEYS } from './ai-budget'
import { AI_BUDGET_VIEWS } from '../alerts/budget-links'
import { parseChanges } from '../ai-budget/unit-changes'

const year = z.coerce.number().int().min(BUDGET_MIN_YEAR).max(BUDGET_MAX_YEAR).optional()
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const uuid = z.string().uuid()
const peopleCursor = z.string().max(80).refine((v) => {
  const [usd, id, ...rest] = v.split('|')
  return rest.length === 0 && /^\d{1,14}(\.\d{1,6})?$/.test(usd ?? '') && uuid.safeParse(id).success
}, 'people_cursor must be <amount>|<teammate id>')

export const AiBudgetSummaryQuery = z.object({
  year,
  view: z.enum(AI_BUDGET_VIEWS).optional(),
  tool: z.enum(BUDGET_TOOL_KEYS).optional(),
})

export const AiBudgetToolsQuery = AiBudgetSummaryQuery

export const AiBudgetUnitsQuery = z.object({
  year,
  month: month.optional(),
  view: z.enum(AI_BUDGET_VIEWS).optional(),
  unit: uuid.optional(),
  people_limit: z.coerce.number().int().min(1).max(50).default(25),
  people_cursor: peopleCursor.optional(),
  people_q: z.string().trim().max(80).optional(),
})

export const AiBudgetExportQuery = z.object({
  report: z.enum(['summary', 'units']).default('summary'),
  year,
  month: month.optional(),
  format: z.enum(['csv']).default('csv'),
})

export const AiBudgetUnitChangesQuery = z.object({
  unit: uuid,
  changes: z
    .string()
    .max(600)
    .default('')
    .transform((raw, ctx) => {
      const parsed = parseChanges(raw)
      if (parsed === null) {
        ctx.addIssue({ code: 'custom', message: 'changes must be a list of model:<25|50|75>, end:<project id> and people:<anthropic|github>:<10|20|40>, with at most one model and one people change' })
        return z.NEVER
      }
      return parsed
    }),
})
