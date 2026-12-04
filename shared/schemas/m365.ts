import { z } from 'zod'
import { isRealUtcDay } from './activity'

const utcDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealUtcDay, 'not a real day')
const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .refine((m) => Number(m.slice(0, 4)) >= 2020, 'too early')

export const M365ConnectBody = z
  .object({
    tenantId: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'a directory (tenant) id'),
    displayName: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
export type M365ConnectBody = z.infer<typeof M365ConnectBody>

export const M365BackfillBody = z
  .object({ from: utcDay, to: utcDay })
  .strict()
  .refine((b) => b.from <= b.to, { message: 'from must not be after to' })
export type M365BackfillBody = z.infer<typeof M365BackfillBody>

export const M365PriceBody = z
  .object({
    kind: z.enum(['credit', 'seat']),
    effectiveMonth: month,
    fundingClass: z.string().trim().min(1).max(60).regex(/^[A-Za-z][A-Za-z0-9]*$/).optional(),
    usdPerUnit: z.number().finite().positive().max(10_000),
  })
  .strict()
  .refine((b) => b.kind === 'credit' || b.fundingClass === undefined, { message: 'a seat price has no funding class' })
export type M365PriceBody = z.infer<typeof M365PriceBody>

export const M365PriceRetireBody = z.object({ id: z.string().uuid() }).strict()

export const M365MonthQuery = z.object({ month: month.optional() }).strict()

export const M365_INGEST_STEPS = [1000, 5000, null] as const
export const M365PeopleSettingsBody = z
  .object({
    fetchDial: z.number().finite().positive().max(1_000_000),
    askDial: z.number().finite().positive().max(1_000_000),
    ingestCap: z.union([z.literal(1000), z.literal(5000), z.null()]),
  })
  .strict()
export type M365PeopleSettingsBody = z.infer<typeof M365PeopleSettingsBody>
