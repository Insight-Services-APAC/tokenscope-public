import { defineEventHandler } from 'h3'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { countsForViewer } from '../../../alerts'
import { loadOpenDecisionCount } from '../../../reconciliation/org-setup-store'
import { refreshOpenDecisionCountOnFirstRead } from '../../../reconciliation/open-decisions-refresh'

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const { entries, placement } = await withRequestRls(event, async (tx) => {
    const counts: Record<string, number> = await countsForViewer(tx)
    let placement: { countedAt: string | null; recounting: boolean } | null = null
    // why(rbac): the settings row is platform-admin only, so only that role gets the count
    if (session.role === 'platform-admin') {
      const { count, topSet, countedAt } = await loadOpenDecisionCount(tx)
      placement = { countedAt, recounting: count == null && topSet }
      if (count != null && count > 0) counts['placement-decisions'] = count
      // why(perf): an uncounted value (null) shows no badge and asks for one count in the background, at most once in a while
      if (count == null && topSet) refreshOpenDecisionCountOnFirstRead(event)
    }
    return { entries: counts, placement }
  })
  return placement ? { entries, placementCountedAt: placement.countedAt, placementRecounting: placement.recounting } : { entries }
})
