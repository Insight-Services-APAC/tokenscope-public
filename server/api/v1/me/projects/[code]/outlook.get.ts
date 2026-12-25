import { createError, defineEventHandler, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { isProjectAdmin } from '../../../../../auth/project-authority'
import { withRequestRls } from '../../../../../db/request-rls'
import { batchedReads } from '../../../../../db/batched-reads'
import { timePhase } from '../../../../../observability/request-timing'
import { findProjectForAdmin, requireProjectMembership } from '../../../../../usage/consumption'
import { loadProjectOutlook, memberCanDecide } from '../../../../../projects/outlook-load'
import { outlookWindowOf } from '../../../../../projects/outlook'
import { MONTH_REGEX } from '../../../../../utils/period'
import { getValidated } from '../../../../../utils/validated-body'
import { requestClock } from '../../../../../utils/request-clock'
import type { ProjectOutlookResponse } from '../../../../../../shared/schemas/project-outlook'

const DAY = /^\d{4}-\d{2}-\d{2}$/

const OutlookWindowQuery = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DAY).optional(),
  to: z.string().regex(DAY).optional(),
})

export default defineEventHandler(async (event): Promise<ProjectOutlookResponse> => {
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidated(event, OutlookWindowQuery)
  const clock = requestClock(event)
  const outlookWindow = outlookWindowOf(query, clock.today)

  return await withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    let project = await timePhase('mpo-project', () => requireProjectMembership(tx, session.teammateId, codeParsed.data))
    if (!project) {
      const asAdmin = await timePhase('mpo-project-admin', () => findProjectForAdmin(tx, codeParsed.data))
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
    // why(rbac): the project page's own rule: a member is shown everyone, anyone else only themself.
    const names = { everyone: project.access === 'member', viewer: session.teammateId }
    return loadProjectOutlook(tx, project, clock, memberCanDecide(session.teammateId, isProjectAdmin(session, project.region_id), clock.now), null, outlookWindow, names)
  }, { isolationLevel: 'repeatable read' })
})
