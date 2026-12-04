import { defineEventHandler } from 'h3'
import { m365VisibleNow } from '../../../../../m365/tenant'
import { loadUnitChanges, loadUnitNeeds } from '../../../../../ai-budget/unit-opening'
import { unitActor } from '../../../../../ai-budget/unit-actions'
import { withUnitScope } from '../../../../../ai-budget/unit-scope'
import { requestClock } from '../../../../../utils/request-clock'
import { canSeeUnitLimits, type UnitOpeningDetail } from '../../../../../../shared/ai-budget/unit-opening'

export default defineEventHandler(async (event) => {
  const clock = requestClock(event)
  return await withUnitScope(event, async (c): Promise<UnitOpeningDetail> => {
    const changes = await loadUnitChanges(c.tx, { unitId: c.unit.id, clock })
    const needs = await loadUnitNeeds(c.tx, { unitId: c.unit.id, clock })
    const actor = await unitActor(c.tx, c.session, c.unit)
    // why(invariant): the people at a Microsoft limit are for admins alone, and only with the preview on and a connected tenant.
    // why(perf): the switch is read only for a caller the role lets see the limits, in one statement (m365VisibleNow).
    const microsoftOn = canSeeUnitLimits(c.session, c.unit.regionId, true) && (await m365VisibleNow(c.tx))
    return {
      unitId: c.unit.id,
      changes,
      needs,
      canAct: actor !== null,
      // why(rbac): read from the role, not the actor, because an admin who owns this unit is classed as its owner for actions.
      canSeeLimits: canSeeUnitLimits(c.session, c.unit.regionId, microsoftOn),
    }
  })
})
