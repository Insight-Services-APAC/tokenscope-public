// why(rbac): the preview switch answers 404 before anything is read; the unit is resolved by the Business Unit report scope (an owner or manager for their own units, the whole company for admins, region admins and whole-company grants), so a unit outside the viewer's scope answers 403 like a missing one.
import type { H3Event } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../auth/rbac'
import { costCentreScopeOpts, requireReportScope } from '../auth/report-scope'
import { requirePreviewOn } from '../db/preview-features'
import { withRequestRls } from '../db/request-rls'
import { resolveCostCentreDrill, type CostCentreRef } from '../reporting/cost-centres'
import { requireUuidParam } from '../utils/require-uuid-param'
import type { Session } from '../utils/auth'
import type { ReportScopeGrants } from '../../shared/auth/report-visibility'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface UnitScopeCtx {
  tx: Tx
  session: Session
  grants: ReportScopeGrants
  unit: CostCentreRef
}

export async function withUnitScope<T>(event: H3Event, fn: (c: UnitScopeCtx) => Promise<T>): Promise<T> {
  const session = await requireAuth(event)
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  return await withRequestRls(event, async (tx) => {
    await requirePreviewOn(tx, 'ai-budget')
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    const unit = await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    return await fn({ tx: tx as unknown as Tx, session, grants, unit })
  })
}
