import { createError } from 'h3'
import { z } from 'zod'
import { OpenEndRangeSchema, parseBound } from '../utils/allocation-validation'
import { RATE_CARD_MAX_LINES } from '../../shared/admin/rate-card-lines'

export const RateCardLineSchema = z.object({
  unit: z.string().min(1).max(64),
  unit_qty: z.number().int().positive().max(1_000_000_000_000),
  unit_cost_usd: z
    .string()
    .regex(
      /^\d{1,6}(\.\d{1,8})?$/,
      'unit_cost_usd must be a positive USD amount with at most 8 decimals and at most 6 integer digits',
    )
    .refine((v) => Number(v) > 0, 'unit_cost_usd must be greater than zero'),
  model: z.string().min(1).max(120).nullable(),
})

export const RateCardBody = z.object({
  scope_key: z
    .string()
    .max(120)
    .regex(/^[a-z0-9-]+:[a-z0-9-]+$/, "scope_key must look like 'provider:tool' (lowercase)"),
  region_id: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    .nullable()
    .optional(),
  // why(invariant): a Business Unit card is priced before its region's card; its region is the unit's own, so the region may be left out
  cou_id: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    .nullable()
    .optional(),
  effective: OpenEndRangeSchema.refine((v: string) => {
    const m = /^\[([^,]+),([^)]*)\)$/.exec(v)
    if (!m) return true
    const midnightUtc = (s: string) => {
      if (s.trim() === '') return true
      const d = parseBound(s)
      return (
        d !== null &&
        d.getUTCHours() === 0 &&
        d.getUTCMinutes() === 0 &&
        d.getUTCSeconds() === 0 &&
        d.getUTCMilliseconds() === 0
      )
    }
    return midnightUtc(m[1]!) && midnightUtc(m[2]!)
  }, 'effective bounds must be midnight UTC (day-aligned) — the costing cache resolves cards per UTC day'),
  basis: z.enum(['list', 'negotiated', 'invoice-derived']),
  provenance: z.record(z.string(), z.unknown()),
  lines: z.array(RateCardLineSchema).min(1).max(RATE_CARD_MAX_LINES),
})

export function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid rate card',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid rate card',
      status: 400,
      detail,
    },
  })
}

export function assertNoDuplicateLines(lines: readonly { unit: string; model: string | null }[]): void {
  const seen = new Set<string>()
  for (const line of lines) {
    const key = `${line.unit}\u0000${line.model ?? ''}`
    if (seen.has(key)) {
      badRequest(`Duplicate line for unit '${line.unit}'${line.model ? ` and model '${line.model}'` : ''}.`)
    }
    seen.add(key)
  }
}
