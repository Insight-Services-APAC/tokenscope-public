import {
  aiBudgetScopeGrant,
  regionScopeGrant,
  type ReportScopeGrants,
} from '../auth/report-visibility'
import { REPORT_SCOPES, type ReportScope } from '../reports/types'

export interface ReportTabInputs {
  grants: ReportScopeGrants
  ownsCostCentre: boolean
  platformAdmin: boolean
  aiBudgetSwitchOn: boolean
  // why(invariant): a person in the system-wide holding region has no real region, so an own-region report would be empty.
  inHoldingRegion: boolean
}

// why(invariant): the one rule for which report tabs a caller has; reports/meta lists them and the menu shows Reporting exactly when this list is not empty.
export function reportTabsFor(i: ReportTabInputs): ReportScope[] {
  const rg = regionScopeGrant(i.grants)
  const grants: Record<ReportScope, boolean> = {
    'ai-budget': aiBudgetScopeGrant(i.grants, {
      switchOn: i.aiBudgetSwitchOn,
      ownsUnit: i.ownsCostCentre,
      platformAdmin: i.platformAdmin,
    }).tab,
    region: rg.tab && (rg.allRegions || rg.crossRegion || !i.inHoldingRegion),
    'cost-centre': i.grants.costCentre !== false,
    finance: i.grants.finance,
  }
  return REPORT_SCOPES.filter((s) => grants[s])
}

// why(perf): the holding-region answer only changes the region tab for a person who holds it without all-regions or cross-region reach, so everyone else skips the one region read.
export function holdingRegionMatters(grants: ReportScopeGrants): boolean {
  const rg = regionScopeGrant(grants)
  return rg.tab && !rg.allRegions && !rg.crossRegion
}
