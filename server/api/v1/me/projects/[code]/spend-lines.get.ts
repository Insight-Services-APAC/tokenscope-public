import { createError, defineEventHandler, getRouterParam, getValidatedQuery } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { isProjectAdmin } from '../../../../../auth/project-authority'
import { isProjectManager } from '../../../../../auth/org-roles'
import { withRequestRls } from '../../../../../db/request-rls'
import { findProjectForAdmin, requireProjectMembership } from '../../../../../usage/consumption'
import { fetchBudgetSpendLines } from '../../../../../usage/budget-spend-lines'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import { MONTH_REGEX, monthKeyUtc } from '../../../../../utils/period'
import { requestClock } from '../../../../../utils/request-clock'
import { BUDGET_LINES_LIMIT, type BudgetSpendLinesResponse } from '../../../../../../shared/usage/budget-spend-lines'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  person: z.string().uuid().optional(),
})

export default defineEventHandler(async (event): Promise<BudgetSpendLinesResponse> => {
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })

  return await withRequestRls(event, async (tx) => {
    let project = await requireProjectMembership(tx, session.teammateId, codeParsed.data)
    if (!project) {
      const asAdmin = await findProjectForAdmin(tx, codeParsed.data)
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
    const manages = await isProjectManager(tx as never, session.teammateId, project.id, clock.now)
    const out = await fetchBudgetSpendLines(tx, project.id, {
      window: { startIso: win.startIso, endIso: win.endIso },
      viewerId: session.teammateId,
      ...(query.person ? { person: query.person } : {}),
      selfOnly: !manages,
      peopleGrant: manages,
      inScope: sql`TRUE`,
    })
    return {
      project: { id: project.id, code: project.code, display_name: project.display_name },
      window: { from: win.from, to: win.to, is_month: win.isMonth, month: win.monthStr ?? monthKeyUtc(new Date(win.startIso)) },
      lines: out.lines,
      more: out.more,
      limit: BUDGET_LINES_LIMIT,
      viewer: manages ? 'manager' : 'self',
      total_usd: out.totalUsd.toFixed(2),
      total_unpriced: out.totalUnpriced,
      listed_usd: out.listedUsd.toFixed(2),
    }
  })
})
