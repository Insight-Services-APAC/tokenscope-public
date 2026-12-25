import { z } from 'zod'
import { ProjectCard, VelocityState } from './usage'

export const CostCentreProject = ProjectCard.omit({ mine_mtd_usd: true, spark: true, role: true, manager_name: true, forecast_end_usd: true, people_split: true }).extend({
  managers: z.array(z.string()),
  cross_cou_member_count: z.number(),
  assigned_other_unit_people: z.number().int().nonnegative(),
  velocity: VelocityState.nullable(),
})
export type CostCentreProject = z.infer<typeof CostCentreProject>

export const CostCentreCard = z.object({
  id: z.string(),
  code: z.string(),
  display_name: z.string(),
  region_code: z.string(),
  project_count: z.number(),
  member_count: z.number(),
  cross_cou_member_count: z.number(),
  mtd_cost_usd: z.string(),
  allocation_usd: z.string(),
  utilisation: z.number().nullable(),
  dollars_incomplete: z.string().optional(),
  lower_bound: z.literal(true).optional(),
  reconciliation: z.object({
    burn_usd: z.string(),
    ingest_only_usd: z.string(),
    not_broken_down_usd: z.string(),
    not_broken_down_people: z.number().int().nonnegative(),
    untagged_usd: z.string(),
    foreign_project_usd: z.string(),
    off_centre_usd: z.string(),
    member_untagged_usd: z.string(),
  }),
  projects: z.array(CostCentreProject),
  omitted_projects: z.object({
    count: z.number(),
    cost_usd: z.string(),
    dormant_count: z.number(),
  }),
})
export type CostCentreCard = z.infer<typeof CostCentreCard>

export const CostCentreWindow = z.object({
  from: z.string(),
  to: z.string(),
  month: z.string().nullable(),
  runs_to_now: z.boolean(),
})
export type CostCentreWindow = z.infer<typeof CostCentreWindow>

export const MyCostCentresResponse = z.object({
  cost_centres: z.array(CostCentreCard),
  total: z.number(),
  window: CostCentreWindow,
  // why(invariant): set only when the window figures were read from the daily rollup (null on the live read), so the page shows its one "as of" line exactly when the figures can lag.
  totals_freshness: z
    .object({ state: z.enum(['current', 'updating', 'behind']), as_of: z.string().nullable() })
    .nullable()
    .optional(),
})
export type MyCostCentresResponse = z.infer<typeof MyCostCentresResponse>
