import { createError, defineEventHandler } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { getValidated } from '../../../../utils/validated-body'
import { peoplePageQueryShape } from '../../../../reporting/engine/people-page'
import { loadPlacementCheck } from '../../../../reconciliation/placement-check-read'
import { placementViewFromQuery } from '../../../../reconciliation/placement-check-page'
import type { PlacementCheckResponse } from '../../../../../shared/placement/placement-check'

const id = z.string().max(64).optional()
const Query = z.object({
  verdict: z.string().max(32).optional(),
  current: id,
  derived: id,
  currentUnit: id,
  derivedUnit: id,
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event): Promise<PlacementCheckResponse> => {
  await requireRole(event, 'platform-admin')
  const query = await getValidated(event, Query)
  const view = placementViewFromQuery(query)
  if (!view) throw createError({ statusCode: 400, statusMessage: 'after is not a valid list position' })
  const { today } = requestClock(event)
  return withRequestRls(event, (tx) => loadPlacementCheck(tx, { today, view }), { isolationLevel: 'repeatable read' })
})
