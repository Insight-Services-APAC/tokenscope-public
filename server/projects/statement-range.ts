import { createError } from 'h3'
import { z } from 'zod'
import { isRealUtcDay } from '#shared/schemas/activity'
import { STATEMENT_MAX_DAYS } from '../../shared/schemas/project-close-out'

const UtcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealUtcDay, { message: 'not a real calendar day' })

export const StatementQuery = z.object({ from: UtcDay, to: UtcDay })

export interface StatementRange {
  from: string
  to: string
  requestedTo: string
  settledThrough: string
  leftOutDay: string | null
}

const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

export function resolveStatementRange(query: unknown, clock: { today: string; settledThrough: string }): StatementRange {
  const parsed = StatementQuery.safeParse(query)
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Give from and to as real UTC days (YYYY-MM-DD)' })
  const { from, to: requestedTo } = parsed.data
  if (from > requestedTo) throw createError({ statusCode: 400, statusMessage: 'The start day is after the end day' })
  // why(invariant): a statement covers settled UTC days only; a range that reaches the still-filling day (or beyond) is cut at the last settled day and says so.
  const to = requestedTo > clock.settledThrough ? clock.settledThrough : requestedTo
  if (from > to) throw createError({ statusCode: 400, statusMessage: `There are no settled days in this range: the last settled day is ${clock.settledThrough}` })
  if (dayDiff(from, to) + 1 > STATEMENT_MAX_DAYS) throw createError({ statusCode: 400, statusMessage: `A statement covers at most ${STATEMENT_MAX_DAYS} days` })
  return { from, to, requestedTo, settledThrough: clock.settledThrough, leftOutDay: requestedTo >= clock.today ? clock.today : null }
}

