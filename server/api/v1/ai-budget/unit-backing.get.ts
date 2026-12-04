import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { costCentreScopeOpts, requireReportScope } from '../../../auth/report-scope'
import { requirePreviewOn } from '../../../db/preview-features'
import { withRequestRls } from '../../../db/request-rls'
import { fetchVisibleCostCentres } from '../../../reporting/cost-centres'
import { loadUnitBacking } from '../../../ai-budget/unit-backing'
import { requestClock } from '../../../utils/request-clock'
import { getValidated } from '../../../utils/validated-body'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { BACKING_PAGE } from '../../../../shared/ai-budget/unit-opening'

const Query = z.object({
  limit: z.coerce.number().int().min(1).max(BACKING_PAGE).default(BACKING_PAGE),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const q = await getValidated(event, Query)
  const clock = requestClock(event)
  return await withRequestRls(event, async (tx) => {
    await requirePreviewOn(tx, 'ai-budget')
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    const visible = await fetchVisibleCostCentres(tx, costCentreScopeOpts(session, grants))
    const units = visible.map((u) => ({
      id: u.id,
      regionId: u.regionId,
      regionCode: u.regionCode,
      // why(rbac): the same rule the actions enforce: an owner of the unit, an admin of its region, or a platform admin; a finance reader sees the row and has no button.
      canAct: u.owned || isPlatformAdmin(session.role) || (session.role === 'admin' && session.regionId === u.regionId),
    }))
    const regions = new Set(visible.map((u) => u.regionId))
    const scopeName =
      visible.length > 0 && visible.every((u) => u.owned)
        ? 'your Business Units'
        : regions.size === 1
          ? (visible[0]?.regionName ?? 'this region')
          : 'the company'
    return await loadUnitBacking(tx as never, { units, viewer: session, scopeName, clock, limit: q.limit, offset: q.offset })
  })
})
