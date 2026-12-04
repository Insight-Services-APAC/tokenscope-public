
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { readValidated } from '../../../../utils/validated-body'
import { loadPlacementApplySet } from '../../../../reconciliation/placement-check-read'
import { PLACEMENT_VERDICTS, type PlacementApplySetResponse } from '../../../../../shared/placement/placement-check'
import { defineDecisionWritingHandler } from '../../../../reconciliation/open-decisions-refresh'

const ref = z.string().min(1).max(64).nullable()
const Side = z.object({ regionId: ref, orgUnitId: ref })
const Body = z.object({
  groups: z.array(z.object({ verdict: z.enum(PLACEMENT_VERDICTS), from: Side, to: Side })).max(2000),
  manualIds: z.array(z.string().uuid()).max(30_000).optional(),
})

export default defineDecisionWritingHandler(async (event): Promise<PlacementApplySetResponse> => {
  await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const { today } = requestClock(event)
  const rows = await withRequestRls(
    event,
    (tx) => loadPlacementApplySet(tx, { today, groups: body.groups, manualIds: body.manualIds ?? [] }),
    { isolationLevel: 'repeatable read' },
  )
  return { rows }
})
