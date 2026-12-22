import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { isProjectAdmin } from '../../../../../auth/project-authority'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { withRequestRls } from '../../../../../db/request-rls'
import { batchedReads } from '../../../../../db/batched-reads'
import { timePhase } from '../../../../../observability/request-timing'
import { findProjectForAdmin, requireProjectMembership } from '../../../../../usage/consumption'
import { loadProjectAgents } from '../../../../../agent-cost/project-agents-load'
import { requireAgentCostOn } from '../../../../../agent-cost/gate'
import { requestClock } from '../../../../../utils/request-clock'
import { requireAgentMonthInRange } from '../../../../../agent-cost/agent-month'
import { MONTH_REGEX } from '../../../../../utils/period'
import { getValidated } from '../../../../../utils/validated-body'
import type { ProjectAgentsResponse } from '../../../../../../shared/agent-cost/project-section'

const AgentsQuery = z.object({ month: z.string().regex(MONTH_REGEX).optional() })

export default defineEventHandler(async (event): Promise<ProjectAgentsResponse> => {
  requireAgentCostOn(event)
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidated(event, AgentsQuery)
  const clock = requestClock(event)
  requireAgentMonthInRange(query.month, clock.today)

  return await withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    let project = await timePhase('mpa-project', () => requireProjectMembership(tx, session.teammateId, codeParsed.data))
    if (!project) {
      const asAdmin = await timePhase('mpa-project-admin', () => findProjectForAdmin(tx, codeParsed.data))
      if (asAdmin && isProjectAdmin(session, asAdmin.region_id)) project = asAdmin
    }
    if (!project) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Project not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Project not found',
          status: 404,
          detail: 'No project with this code among your current memberships.',
        },
      })
    }
    const out = await loadProjectAgents(tx, project, clock, query.month ?? null, isPlatformAdmin(session.role))
    if (!out) throw createError({ statusCode: 404, statusMessage: 'No agents are linked to this project' })
    return out
  }, { isolationLevel: 'repeatable read' })
})
