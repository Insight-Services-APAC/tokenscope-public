import { createError, defineEventHandler, getRouterParam, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../auth/rbac'
import { resolveReportGrants } from '../../../../auth/report-scope'
import { withRequestRls } from '../../../../db/request-rls'
import {
  withReportCache,
  identityKey,
  normalizedQuery,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import {
  resolveProjectReportsAdmission,
  fetchProjectContribution,
  projectPeopleScopeExpr,
  projectRemainderLabel,
  splitProjectContribution,
} from '../../../../reporting/project-depth'
import { resolveDrillScope } from '../../../../reporting/teammate'
import { peopleGrant } from '../../../../assignments/http'
import { projectAssignedLines } from '../../../../assignments/read'
import {
  ONE_PROJECT_PAGE,
  completeOneProjectSpend,
  projectAssignedFreshness,
  projectTotalUsd,
} from '../../../../usage/complete-spend'
import { fetchProjectAllocation } from '../../../../usage/consumption'
import { providerStatesForWindow } from '../../../../reports/settling'
import { reportCoverageMeta } from '../../../../reports/coverage-meta'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import { requestClock } from '../../../../utils/request-clock'
import { parseSpendLens } from '../../../../../shared/usage/lens'
import { m365IncompleteNote } from '../../../../../shared/usage/microsoft-surface'
import { codexLowerBoundUsd } from '../../../../../shared/usage/openai-surface'
import { restOfPeople, statedAmount } from '../../../../../shared/projects/people-list'
import { m365VisibleNow } from '../../../../m365/tenant'
import { combinedIncompleteNote } from '../../../../../shared/agent-cost/incomplete-words'
import { fetchAgentTotalsForProjects } from '../../../../agent-cost/project-agent-totals'
import type { ReportsProjectChargebackResponse } from '../../../../../shared/reports/project-chargeback'
import {
  fetchProjectChargebackContributors,
  fetchProjectChargebackSeries,
} from '../../../../reporting/project-chargeback'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  src: z.string().max(120).optional(),
  lane: z.unknown().optional(),
})

const DAY_MS = 86_400_000

// why(perf): a closed status list; a transient failure must propagate so the response cache never keeps a degraded body for its TTL.
const NO_DRILL_FRAME_STATUSES: ReadonlySet<number> = new Set([400, 403, 404])

function isUnusableFrame(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode
  return typeof status === 'number' && NO_DRILL_FRAME_STATUSES.has(status)
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const codeParsed = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const lane = parseSpendLens(query.lane)
  const clock = requestClock(event)
  const now = new Date(clock.now)
  const win = resolveReportWindow(query, { now })
  const window = { startIso: win.startIso, endIso: win.endIso }
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))

  const { grants, admission, drill, m365 } = await withRequestRls(event, async (tx) => {
    const grants = await resolveReportGrants(event, tx, session)
    const admission = await resolveProjectReportsAdmission(tx, session, grants, codeParsed.data)
    const drill = query.src
      ? await resolveDrillScope(tx, session, grants, query.src).catch((err: unknown) => {
          if (isUnusableFrame(err)) return null
          throw err
        })
      : null
    return { grants, admission, drill, m365: await m365VisibleNow(tx) }
  })

  return await withReportCache(
    event,
    [
      'reports/project',
      admission.key,
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.project}`,
      `people:${grants.teammate}`,
      `m365:${m365}`,
      `drill:${drill?.key ?? 'none'}`,
      `lane:${lane}`,
    ],
    () =>
      withRequestRls(event, async (tx) => {
        const spanDays = Math.round((Date.parse(win.endIso) - Date.parse(win.startIso)) / DAY_MS)
        const elapsedDays = Math.max(
          1,
          Math.min(Math.ceil((now.getTime() - Date.parse(win.startIso)) / DAY_MS), spanDays),
        )
        const projectBlock = {
          id: admission.project.id,
          code: admission.project.code,
          display_name: admission.project.displayName,
        }
        const windowBlock = {
          from: win.from,
          to: win.to,
          is_month: win.isMonth,
          month: win.monthStr ?? month,
          days_elapsed: elapsedDays,
          days_in_window: spanDays,
        }

        if (lane === 'chargeback') {
          const [cb, rows] = await Promise.all([
            fetchProjectChargebackSeries(tx, admission.project.id, window),
            fetchProjectChargebackContributors(
              tx,
              admission.project.id,
              window,
              projectPeopleScopeExpr(admission),
            ),
          ])
          const contribution = await splitProjectContribution(tx, rows, win, {
            grants,
            teammateId: session.teammateId,
            drill: drill ? { scope: drill.usage, token: drill.token } : null,
          })
          const body: ReportsProjectChargebackResponse = {
            project: projectBlock,
            admitted_by: grants.project,
            scope: { src: query.src ?? null },
            window: windowBlock,
            lane,
            chargeback: {
              total_usd: cb.totalUsd.toFixed(2),
              series: cb.series.map((d) => ({ date: d.date, cost_usd: d.usd.toFixed(2) })),
              contributors: {
                named: contribution.named.map((r) => ({
                  teammate_id: r.teammateId,
                  display_name: r.displayName,
                  cost_usd: r.usd.toFixed(2),
                  is_active: r.isActive,
                  can_drill: r.canDrill,
                })),
                remainder: {
                  members: contribution.remainder.members,
                  label: projectRemainderLabel(contribution.remainder.members),
                  cost_usd: contribution.remainder.usd.toFixed(2),
                },
                rows_total_usd: contribution.totalUsd.toFixed(2),
              },
              settling: providerStatesForWindow(win, now).find((s) => s.vendor === 'anthropic')!,
            },
          }
          return body
        }

        const lastDay = new Date(Date.parse(win.endIso) - 1).toISOString().slice(0, 10)
        const [spend, allocation, contribution, coverage, assignedFreshness, agentTotals] = await Promise.all([
          completeOneProjectSpend(tx, admission.project.id, window, ONE_PROJECT_PAGE),
          fetchProjectAllocation(tx, admission.project.id, window),
          fetchProjectContribution(tx, admission, win, {
            grants,
            teammateId: session.teammateId,
            drill: drill ? { scope: drill.usage, token: drill.token } : null,
          }),
          reportCoverageMeta(tx),
          projectAssignedFreshness(tx, admission.project.id, window),
          // why(invariant): the same agent totals and completeness rule as the member page, so the two pages cannot disagree; with the source off this runs no statement.
          fetchAgentTotalsForProjects(tx, [admission.project.id], win.startIso.slice(0, 10), lastDay < clock.today ? lastDay : clock.today, clock.settledThrough),
        ])
        const { lines: assignedLines, other: assignedOther } = await projectAssignedLines(
          tx,
          contribution.assignedByAssignment,
          clock.today,
          () => peopleGrant(event, tx, session),
        )

        const agentTotal = agentTotals.get(admission.project.id)
        const windowCostUsd = projectTotalUsd(spend, agentTotal?.costUsd ?? 0)
        const incomplete = combinedIncompleteNote(m365IncompleteNote(spend.m365?.unpricedMonths), agentTotal?.incomplete ?? [])
        const totalFloor = !!incomplete || spend.unpricedLeftOut === true
        const windowCost = (totalFloor ? codexLowerBoundUsd(windowCostUsd) : windowCostUsd).toFixed(2)
        const assignedAll = statedAmount(contribution.assigned)
        const remainder = statedAmount(contribution.remainder)
        const agentCost = agentTotal ? statedAmount({ usd: agentTotal.costUsd, unpriced: agentTotal.incomplete.length > 0 }) : null
        return {
          project: projectBlock,
          admitted_by: grants.project,
          scope: { src: query.src ?? null },
          window: windowBlock,
          lane,
          budget: {
            window_cost_usd: windowCost,
            allocation_usd: allocation.toFixed(2),
            ...(incomplete ? { dollars_incomplete: incomplete } : {}),
            ...((agentTotal?.incomplete.length ?? 0) > 0 ? { agent_incomplete: true as const } : {}),
            ...(spend.unpricedLeftOut ? { lower_bound: true as const } : {}),
            // why(invariant): window_cost_usd stays the budget total; the agents' part rides beside it so the placement bar gives it its own segment. Absent when the source is off or nothing is linked.
            ...(agentCost ? { agent_cost_usd: agentCost.cost_usd } : {}),
          },
          contribution: {
            named: contribution.named.map((r) => ({
              teammate_id: r.teammateId,
              display_name: r.displayName,
              ...statedAmount(r),
              is_active: r.isActive,
              can_drill: r.canDrill,
            })),
            rest: restOfPeople(contribution.named, { usd: windowCost, floor: totalFloor }, [remainder.cost_usd, assignedAll.cost_usd, ...(agentCost ? [agentCost.cost_usd] : [])]),
            remainder: {
              members: contribution.remainder.members,
              label: projectRemainderLabel(contribution.remainder.members),
              ...remainder,
            },
            assigned: assignedLines.map((a) => ({
              assignment_id: a.id,
              units: a.units,
              named_count: a.namedCount,
              covered_count: a.coveredCount,
              from_day: a.fromDay,
              to_day: a.toDay,
              people: a.people,
              // why(security): an amount that is withheld says nothing of itself, not even that part of it has no price.
              ...(a.amountShown ? statedAmount({ usd: a.costUsd, unpriced: a.unpriced }) : { cost_usd: null }),
            })),
            assigned_other: assignedOther
              ? { assignments: assignedOther.assignments, ...statedAmount({ usd: assignedOther.costUsd, unpriced: assignedOther.unpriced }) }
              : null,
            assigned_usd: assignedAll.cost_usd,
            ...(assignedAll.lower_bound ? { assigned_lower_bound: true as const } : {}),
            assigned_people: contribution.assigned.people,
            assigned_freshness: assignedFreshness
              ? { state: assignedFreshness.state, as_of: assignedFreshness.asOf }
              : null,
            rows_total_usd: statedAmount({ usd: contribution.totalUsd, unpriced: [...contribution.named, contribution.remainder, contribution.assigned].some((r) => r.unpriced) }).cost_usd,
          },
          meta: {
            providerStates: providerStatesForWindow(win, now),
            coverage,
          },
        }
      }),
    { m365 },
  )
})
