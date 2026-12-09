import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { isProjectAdmin } from '../../../../../auth/project-authority'
import { withRequestRls } from '../../../../../db/request-rls'
import { findProjectForAdmin, requireProjectMembership } from '../../../../../usage/consumption'
import { memberCanDecide } from '../../../../../projects/outlook-load'
import { loadBudgetEndAlert } from '../../../../../projects/budget-end'
import { loadGettingStarted } from '../../../../../projects/getting-started-load'
import { requestClock } from '../../../../../utils/request-clock'
import type { ProjectSetupResponse } from '../../../../../../shared/projects/setup'

const notFound = () =>
  createError({
    statusCode: 404,
    statusMessage: 'Project not found',
    data: { type: 'https://tokenscope.example.com/errors/not-found', title: 'Project not found', status: 404, detail: 'No project with this code among your current memberships.' },
  })

// why(rbac): managers only, checked here and not only hidden on the page: a plain member gets 403, a stranger the same 404 as the rest of the project page.
export default defineEventHandler(async (event): Promise<ProjectSetupResponse> => {
  const session = await requireAuth(event)
  const code = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!code.success) throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  const clock = requestClock(event)

  return await withRequestRls(event, async (tx) => {
    let project = await requireProjectMembership(tx, session.teammateId, code.data)
    if (!project) {
      const asAdmin = await findProjectForAdmin(tx, code.data)
      if (asAdmin && isProjectAdmin(session, asAdmin.region_id)) project = asAdmin
    }
    if (!project) throw notFound()
    const admin = isProjectAdmin(session, project.region_id)
    if (!(await memberCanDecide(session.teammateId, admin, clock.now)(tx, project.id))) {
      throw createError({ statusCode: 403, statusMessage: 'Forbidden' })
    }
    const [budgetEnd, gettingStarted] = await Promise.all([
      loadBudgetEndAlert(tx, project.id, clock),
      loadGettingStarted(tx, project.id, clock),
    ])
    return { today: clock.today, settled_through: clock.settledThrough, budget_end: budgetEnd, getting_started: gettingStarted }
  })
})
