import { createError, defineEventHandler, getRouterParam, getValidatedQuery, setHeader } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { resolveReportGrants } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import {
  withReportCache,
  identityKey,
  normalizedQuery,
} from '../../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import {
  resolveDrillScope,
  fetchTeammateIdentity,
  subjectHasInScopeRow,
  fetchTeammateTokenSheet,
  fetchTeammateContribution,
  teammateDrillKey,
  writeDrillAudit,
} from '../../../../../reporting/teammate'
import { batchedReads } from '../../../../../db/batched-reads'
import { subjectFreshness } from '../../../../../reporting/teammate-freshness'
import { teammateDrillAdmission } from '../../../../../../shared/auth/report-visibility'
import { providerStatesForWindow } from '../../../../../reports/settling'
import { reportCoverageMeta } from '../../../../../reports/coverage-meta'
import { MONTH_REGEX, monthKeyUtc } from '../../../../../utils/period'
import { isUuid } from '../../../../../utils/uuid'
import { requestClock } from '../../../../../utils/request-clock'
import { resolveRollupGate } from '../../../../../usage/rollup-gate'

const Query = z.object({
  src: z.string().min(1),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

function forbidden(): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail:
        'This teammate is not visible in the scope you opened this view from, or your role does not grant the per-teammate reports depth.',
    },
  })
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const subjectId = getRouterParam(event, 'id')
  if (!subjectId || !isUuid(subjectId)) {
    throw createError({ statusCode: 400, statusMessage: 'invalid teammate id' })
  }
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const now = new Date(requestClock(event).now)
  const win = resolveReportWindow(query, { now })
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))

  // why(security): a browser cache hit would skip the audit row and the freshness refusal on this named-person surface.
  setHeader(event, 'cache-control', 'no-store')

  const gate = await withRequestRls(event, async (tx) => {
    const grants = await resolveReportGrants(event, tx, session)
    const scope = await resolveDrillScope(tx, session, grants, query.src)

    const btx = batchedReads(tx)
    const [rollupGate, [identity, hasRow]] = await Promise.all([
      resolveRollupGate(btx, win, now.toISOString(), subjectId),
      (async () => {
        const id = await fetchTeammateIdentity(btx, subjectId)
        return [id, id ? await subjectHasInScopeRow(btx, scope.usage, subjectId, win) : false] as const
      })(),
    ])

    const decision = teammateDrillAdmission(
      { grants },
      {
        id: identity?.id ?? null,
        hasInScopeWindowRow: hasRow,
        isActive: identity?.isActive === true,
        isProvisional: identity?.isProvisional,
      },
      { src: scope.token, held: true },
      { from: win.from, to: win.to },
    )
    if (!decision.admit) forbidden()

    const freshness = await subjectFreshness(tx, scope.usage, subjectId, win, now, rollupGate)
    return { grants, scope, identity: identity!, freshness, rollupGate }
  })

  await writeDrillAudit(event, 'report-teammate-viewed', {
    actorTeammateId: session.teammateId,
    subjectId,
    payload: {
      src: gate.scope.token,
      window: { from: win.from, to: win.to },
      month,
      refused: gate.freshness.stale != null,
    },
  })

  if (gate.freshness.stale) {
    return {
      subject: publicIdentity(gate.identity),
      scope: { src: gate.scope.token, label: gate.scope.label },
      window: windowMeta(win, month),
      refusal: {
        reason: 'coverage-stale' as const,
        provider: gate.freshness.stale.provider,
        ageHours: gate.freshness.stale.ageHours,
        threshold: gate.freshness.thresholdHours,
      },
    }
  }

  const body = await withReportCache(
    event,
    [
      'reports/teammate',
      teammateDrillKey(gate.scope, subjectId),
      normalizedQuery(query),
      identityKey(session),
      `grant:${gate.grants.teammate}`,
    ],
    () =>
      withRequestRls(event, async (tx) => {
        // why(invariant): the gate is read again inside the data snapshot, so the rows are never read against a rollup state older than the data.
        const rollupGate = await resolveRollupGate(tx, win, now.toISOString(), subjectId)
        const [tokensheet, contribution, coverage] = await Promise.all([
          fetchTeammateTokenSheet(tx, gate.scope.usage, subjectId, win, rollupGate),
          fetchTeammateContribution(tx, gate.scope.usage, subjectId, win, rollupGate),
          reportCoverageMeta(tx),
        ])
        return {
          subject: publicIdentity(gate.identity),
          scope: { src: gate.scope.token, label: gate.scope.label },
          window: windowMeta(win, month),
          headlineUsd: contribution.headlineUsd,
          activeDays: contribution.activeDays,
          tokensheet: tokensheet.map((r) => ({
            project_id: r.projectId,
            project_code: r.projectCode,
            project_name: r.projectName,
            contribution_usd: r.contributionUsd.toFixed(2),
            project_window_usd: r.projectWindowUsd.toFixed(2),
            allocation_usd: r.allocationUsd == null ? null : r.allocationUsd.toFixed(2),
            share_pct: r.sharePct,
          })),
          surfaceMix: contribution.surfaceMix,
          provenanceMix: contribution.provenanceMix,
          worklistPressure: {
            untagged_usd: contribution.worklist.untaggedUsd.toFixed(2),
            untagged_days: contribution.worklist.untaggedDays,
            activity_tagged_usd: contribution.worklist.activityTaggedUsd.toFixed(2),
            untaggable_usd: contribution.worklist.untaggableUsd.toFixed(2),
          },
          meta: {
            providerStates: providerStatesForWindow(win, now),
            coverage,
          },
        }
      }, { isolationLevel: 'repeatable read' }),
  )
  setHeader(event, 'cache-control', 'no-store')
  return body
})

function publicIdentity(i: {
  id: string
  displayName: string
  practice: string | null
  region: string | null
  costOwningUnit: string | null
}) {
  return {
    id: i.id,
    display_name: i.displayName,
    practice: i.practice,
    region: i.region,
    cost_owning_unit: i.costOwningUnit,
  }
}

function windowMeta(
  win: { from: string; to: string; isMonth: boolean; monthStr: string | null },
  month: string,
) {
  return { from: win.from, to: win.to, is_month: win.isMonth, month: win.monthStr ?? month }
}
