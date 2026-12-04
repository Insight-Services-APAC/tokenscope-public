import { createError, defineEventHandler, getRouterParam, getValidatedQuery, setHeader } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { resolveReportGrants } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import {
  resolveDrillScope,
  fetchTeammateIdentity,
  subjectHasInScopeRow,
  fetchTeammateTokenSheet,
  tokenSheetToCsv,
  writeDrillAudit,
} from '../../../../../reporting/teammate'
import {
  subjectFreshness,
  TEAMMATE_FRESHNESS_THRESHOLD_HOURS,
} from '../../../../../reporting/teammate-freshness'
import { teammateDrillAdmission } from '../../../../../../shared/auth/report-visibility'
import { MONTH_REGEX } from '../../../../../utils/period'
import { isUuid } from '../../../../../utils/uuid'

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
  const now = new Date()
  const win = resolveReportWindow(query, { now })

  // why(security): a downloaded named-person dataset is never cached.
  setHeader(event, 'cache-control', 'no-store')

  const { scope, identity, rows, stale } = await withRequestRls(event, async (tx) => {
    const grants = await resolveReportGrants(event, tx, session)
    const scope = await resolveDrillScope(tx, session, grants, query.src)
    const identity = await fetchTeammateIdentity(tx, subjectId)
    const hasRow = identity ? await subjectHasInScopeRow(tx, scope.usage, subjectId, win) : false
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

    const freshness = await subjectFreshness(tx, scope.usage, subjectId, win, now)
    if (freshness.stale) return { scope, identity: identity!, rows: [], stale: freshness.stale }

    const rows = await fetchTeammateTokenSheet(tx, scope.usage, subjectId, win)
    return { scope, identity: identity!, rows, stale: null }
  })

  await writeDrillAudit(event, 'report-teammate-export', {
    actorTeammateId: session.teammateId,
    subjectId,
    payload: {
      src: scope.token,
      window: { from: win.from, to: win.to },
      rows: rows.length,
      refused: stale != null,
    },
  })

  if (stale) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Conflict',
      data: {
        type: 'https://tokenscope.example.com/errors/coverage-stale',
        title: 'Coverage is stale',
        status: 409,
        detail: `Provider coverage for ${stale.provider} is ${stale.ageHours == null ? 'not established' : `${stale.ageHours} h old`} against a ${TEAMMATE_FRESHNESS_THRESHOLD_HOURS} h threshold — figures are withheld until it catches up.`,
      },
    })
  }

  setHeader(event, 'content-type', 'text/csv; charset=utf-8')
  setHeader(
    event,
    'content-disposition',
    `attachment; filename="teammate-${subjectId}-${win.from}_${win.to}.csv"`,
  )
  return tokenSheetToCsv(identity, scope, win, rows)
})
