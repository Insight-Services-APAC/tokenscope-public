import { z } from 'zod'
import { displayText, PROJECT_NAME_MAX } from '#shared/schemas/display-text'
import { BudgetUsdSchema } from '../utils/allocation-validation'

export const ProjectCodeSchema = z
  .string()
  .min(2)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'invalid project code')

export const WbsCodeSchema = z.union([
  z.string().trim().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'invalid WBS code'),
  z.literal(''),
])

export const ProjectTypeSchema = z.enum(['billable', 'pursuit', 'internal'])

export const ProjectNameSchema = displayText(PROJECT_NAME_MAX)

export const IsoInstantSchema = z.string().datetime({ offset: true })

export const PositiveBudgetUsdSchema = BudgetUsdSchema.refine((v) => Number(v) > 0, {
  message: 'budget must be greater than zero',
})

export const BudgetInputSchema = z
  .object({
    amount_usd: PositiveBudgetUsdSchema,
    from: IsoInstantSchema,
    to: IsoInstantSchema,
  })
  .refine((b) => Date.parse(b.from) < Date.parse(b.to), {
    message: 'budget period must end after it starts',
    path: ['to'],
  })

export type BudgetInput = z.infer<typeof BudgetInputSchema>

export const NoteSchema = z.string().trim().min(1).max(2000)

export const ProjectRequestBody = z
  .object({
    idempotency_key: z.string().uuid().optional(),
    suggested_code: ProjectCodeSchema.optional(),
    // why(security): the name goes into TokenScope's mail to admins, where a mail client turns an address into a link.
    display_name: ProjectNameSchema.refine((s) => !/:\/\/|www\./i.test(s), 'A project name cannot contain a web address.'),
    type: ProjectTypeSchema,
    region_id: z.string().uuid(),
    cost_owning_unit_id: z.string().uuid(),
    wbs_code: WbsCodeSchema.optional(),
    end_date: IsoInstantSchema.optional(),
    proposed_pm_teammate_id: z.string().uuid().optional(),
    budget: BudgetInputSchema,
    justification: NoteSchema,
  })
  .strict()

export const ApproveProjectRequestBody = z
  .object({
    code: ProjectCodeSchema,
    display_name: ProjectNameSchema.optional(),
    type: ProjectTypeSchema.optional(),
    region_id: z.string().uuid().optional(),
    cost_owning_unit_id: z.string().uuid().optional(),
    wbs_code: WbsCodeSchema.optional(),
    end_date: IsoInstantSchema.nullable().optional(),
    pm_teammate_id: z.string().uuid().optional(),
    budget: BudgetInputSchema.optional(),
    note: NoteSchema.optional(),
  })
  .strict()

export const RejectProjectRequestBody = z.object({ note: NoteSchema }).strict()
