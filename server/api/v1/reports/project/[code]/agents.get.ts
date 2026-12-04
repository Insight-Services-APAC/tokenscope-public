import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { resolveReportGrants } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { batchedReads } from '../../../../../db/batched-reads'
import { resolveProjectReportsAdmission } from '../../../../../reporting/project-depth'
import { loadProjectAgents } from '../../../../../agent-cost/project-agents-load'
import { requireAgentCostOn } from '../../../../../agent-cost/gate'
import { requestClock } from '../../../../../utils/request-clock'
import type { ProjectAgentsResponse } from '../../../../../../shared/agent-cost/project-section'

export default defineEventHandler(async (event): Promise<ProjectAgentsResponse> => {
  requireAgentCostOn(event)
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const clock = requestClock(event)

  return await withRequestRls(event, async (rtx) => {
    const grants = await resolveReportGrants(event, rtx, session)
    const admission = await resolveProjectReportsAdmission(rtx, session, grants, codeParsed.data)
    const tx = batchedReads(rtx)
    const out = await loadProjectAgents(
      tx,
      {
        id: admission.project.id,
        code: admission.project.code,
        display_name: admission.project.displayName,
        region_id: admission.project.regionId,
      },
      clock,
    )
    if (!out) throw createError({ statusCode: 404, statusMessage: 'No agents are linked to this project' })
    return out
  }, { isolationLevel: 'repeatable read' })
})
