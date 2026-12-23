import { createError, defineEventHandler, getRouterParam, getValidatedQuery, setHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { resolveReportGrants } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import { resolveProjectReportsAdmission, projectPeopleScopeExpr } from '../../../../../reporting/project-depth'
import { writeDrillAudit } from '../../../../../reporting/teammate'
import { fetchBudgetSpendLines } from '../../../../../usage/budget-spend-lines'
import { MONTH_REGEX, monthKeyUtc } from '../../../../../utils/period'
import { requestClock } from '../../../../../utils/request-clock'
import { isProjectManager } from '../../../../../auth/org-roles'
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

  const { grants, admission, manages } = await withRequestRls(event, async (tx) => {
    const grants = await resolveReportGrants(event, tx, session)
    const admission = await resolveProjectReportsAdmission(tx, session, grants, codeParsed.data)
    return { grants, admission, manages: await isProjectManager(tx as never, session.teammateId, admission.project.id, clock.now) }
  })

  if (query.person && query.person !== session.teammateId) {
    await writeDrillAudit(event, 'report-teammate-viewed', {
      actorTeammateId: session.teammateId,
      subjectId: query.person,
      payload: { project_id: admission.project.id, window: { from: win.from, to: win.to } },
    })
  }

  const body = await withReportCache<BudgetSpendLinesResponse>(
    event,
    [
      'reports/project/spend-lines',
      admission.key,
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.project}`,
      `people:${grants.teammate}`,
      `pm:${manages}`,
    ],
    () =>
      withRequestRls(event, async (tx) => {
        const out = await fetchBudgetSpendLines(tx, admission.project.id, {
          window: { startIso: win.startIso, endIso: win.endIso },
          viewerId: session.teammateId,
          ...(query.person ? { person: query.person } : {}),
          selfOnly: false,
          peopleGrant: manages || grants.teammate === 'people-scope',
          inScope: manages ? sql`TRUE` : projectPeopleScopeExpr(admission),
        })
        return {
          project: { id: admission.project.id, code: admission.project.code, display_name: admission.project.displayName },
          window: { from: win.from, to: win.to, is_month: win.isMonth, month: win.monthStr ?? monthKeyUtc(new Date(win.startIso)) },
          lines: out.lines,
          more: out.more,
          limit: BUDGET_LINES_LIMIT,
          viewer: 'manager',
          total_usd: out.totalUsd.toFixed(2),
          total_unpriced: out.totalUnpriced,
          listed_usd: out.listedUsd.toFixed(2),
        }
      }),
  )
  // why(security): a browser cache hit would skip the audit row of an opened person.
  if (query.person) setHeader(event, 'cache-control', 'no-store')
  return body
})
