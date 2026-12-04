import { defineEventHandler, getHeader } from 'h3'
import { z } from 'zod'
import { readValidated } from '../../../utils/validated-body'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { createProject } from '../../../projects/create-project'
import {
  BudgetInputSchema,
  IsoInstantSchema,
  ProjectCodeSchema,
  ProjectNameSchema,
  ProjectTypeSchema,
  WbsCodeSchema,
} from '../../../projects/schemas'
import { clientAddress } from '../../../utils/client-address'

const Body = z.object({
  code: ProjectCodeSchema,
  display_name: ProjectNameSchema,
  type: ProjectTypeSchema,
  region_id: z.string().uuid(),
  cost_owning_unit_id: z.string().uuid(),
  wbs_code: WbsCodeSchema.optional(),
  end_date: IsoInstantSchema.optional(),
  pm_teammate_id: z.string().uuid().optional(),
  budget: BudgetInputSchema.optional(),
  allow_burned_code: z.boolean().optional(),
})

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  await requireRegionScope(event, body.region_id)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    const result = await createProject(
      tx,
      { kind: 'teammate', teammateId: caller.teammateId },
      body,
      { source: 'admin', ipAddress: ip, userAgent: ua },
    )
    return {
      id: result.project.id,
      code: result.project.code,
      is_onboarded: result.project.isOnboarded,
      ...(result.allocation ? { allocation_id: result.allocation.id } : {}),
    }
  })
})
