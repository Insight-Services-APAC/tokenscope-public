import { defineEventHandler, setHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireAuth } from '../../../auth/rbac'
import { withRequestRls } from '../../../db/request-rls'
import { resolveReportAccess } from '../../../auth/report-scope'
import { billRowsSql } from '../../../usage/spend/billed'
import { aiBudgetScopeGrant, regionScopeGrant } from '../../../../shared/auth/report-visibility'
import { providerStatesForMonth } from '../../../reports/settling'
import { copilotFinanceMode } from '../../../reports/copilot-mode'
import { monthKeyUtc } from '../../../utils/period'
import { isPreviewOn } from '../../../db/preview-features'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { holdingRegionMatters, reportTabsFor } from '../../../../shared/nav/report-tabs'
import { isInHoldingRegion } from '../../../auth/nav-visibility'

interface FloorRow extends Record<string, unknown> {
  usage: string | null
  bill: string | null
  reconciliation: string | null
}

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const now = new Date()
  const currentMonth = monthKeyUtc(now)

  return await withRequestRls(event, async (tx) => {
    const [access, floorRows] = await Promise.all([
      resolveReportAccess(event, tx, session),
      tx.execute<FloorRow>(sql`
        -- why(perf): MIN over v_complete_usage can use no index; the floor view avoids scanning the whole estate.
        SELECT (SELECT month_floor FROM v_usage_month_floor) AS usage,
               (SELECT to_char(MIN(m.day), 'YYYY-MM') FROM (${billRowsSql({ basis: 'billed', window: null, groupBy: ['day'] })}) m) AS bill,
               (SELECT to_char(MIN(period_date), 'YYYY-MM') FROM reconciliation_record) AS reconciliation`),
    ])
    const { grants: g, permissions } = access

    const aiBudgetSwitchOn = await isPreviewOn(tx, 'ai-budget')
    const aiBudget = aiBudgetScopeGrant(g, {
      switchOn: aiBudgetSwitchOn,
      ownsUnit: access.ownsCostCentre,
      platformAdmin: isPlatformAdmin(session.role),
    })

    const scopes = reportTabsFor({
      grants: g,
      ownsCostCentre: access.ownsCostCentre,
      platformAdmin: isPlatformAdmin(session.role),
      aiBudgetSwitchOn,
      inHoldingRegion: holdingRegionMatters(g) ? await isInHoldingRegion(tx, session.regionId) : false,
    })
    const defaultScope = scopes[0] ?? null

    const [floors] = [...floorRows]
    const monthFloors = {
      usage: floors?.usage ?? null,
      bill: floors?.bill ?? null,
      reconciliation: floors?.reconciliation ?? null,
    }
    const overall =
      [monthFloors.usage, monthFloors.bill, monthFloors.reconciliation]
        .filter((m): m is string => Boolean(m))
        .sort()[0] ?? currentMonth


    // why(security): the response carries grant state that changes the moment an admin grants or revokes report access.
    setHeader(event, 'cache-control', 'no-store')

    const rg = regionScopeGrant(g, session.role)

    return {
      scopes,
      defaultScope,
      region: {
        landing: rg.landing,
        allRegions: rg.allRegions,
      },
      monthFloors: { ...monthFloors, overall },
      drill: { teammate: g.teammate, project: g.project },
      aiBudget: aiBudget.tab ? { audience: aiBudget.audience, canSetBudgets: aiBudget.canSetBudgets } : null,
      providerStates: providerStatesForMonth(currentMonth, now),
      copilotMode: copilotFinanceMode(),
      ...(permissions.length ? { permissions } : {}),
    }
  })
})
