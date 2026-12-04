import { createError, defineEventHandler } from 'h3'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { AiBudgetUnitChangesQuery } from '../../../../shared/schemas/ai-budget-views'
import { requireAuth } from '../../../auth/rbac'
import { previewSwitches } from '../../../db/preview-features'
import { withRequestRls } from '../../../db/request-rls'
import { getActiveOwnedCostCentreIds } from '../../../auth/org-roles'
import { resolveAiBudgetAudience } from '../../../ai-budget/audience'
import { loadUnitChanges, UnitChangesUnitMissing } from '../../../ai-budget/unit-changes'
import { requestClock } from '../../../utils/request-clock'
import { getValidated } from '../../../utils/validated-body'

const notFound = () => createError({ statusCode: 404, statusMessage: 'Not Found' })

// why(rbac): switch off is 404 before any figure is read; an owner reads only a unit they own, and any other unit or a missing one is the same 404.
// why(invariant): one preview read answers both switches, a platform admin needs no grant lookup, an owner of the unit one ownership read, and the tenant check rides the facts statement; this keeps the request inside 12 statements.
export default defineEventHandler(async (event) => {
  const q = await getValidated(event, AiBudgetUnitChangesQuery)
  const session = await requireAuth(event)
  return await withRequestRls(event, async (tx) => {
    const switches = await previewSwitches(tx)
    if (!switches['ai-budget']) throw notFound()
    if (!isPlatformAdmin(session.role)) {
      const owned = await getActiveOwnedCostCentreIds(tx as never, session.teammateId)
      if (!owned.includes(q.unit)) {
        const audience = await resolveAiBudgetAudience(event, tx as never, session, { allowOwner: true })
        if (audience.kind === 'owner') throw notFound()
      }
    }
    try {
      return await loadUnitChanges(tx as never, { unitId: q.unit, clock: requestClock(event), chosen: q.changes, microsoftOn: switches['m365-copilot'] })
    } catch (e) {
      if (e instanceof UnitChangesUnitMissing) throw notFound()
      throw e
    }
  })
})
