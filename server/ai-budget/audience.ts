import { createError, type H3Event } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { isPlatformAdmin } from '../../shared/auth/roles'
import type { ReportScopeGrants } from '../../shared/auth/report-visibility'
import { getActiveOwnedCostCentreIds } from '../auth/org-roles'
import { resolveReportGrants } from '../auth/report-scope'
import type { Session } from '../utils/auth'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type AiBudgetAudience =
  | { kind: 'all'; grants: ReportScopeGrants }
  | { kind: 'owner'; unitIds: string[]; grants: ReportScopeGrants }

function forbidden(detail: string): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: { type: 'https://tokenscope.example.com/errors/forbidden', title: 'Forbidden', status: 403, detail },
  })
}

// why(rbac): platform admins and finance-grant holders see the company; a Business Unit owner sees only the units they own and only where allowOwner; a region admin is neither and gets nothing.
export async function resolveAiBudgetAudience(
  event: H3Event,
  tx: Tx,
  session: Session,
  opts: { allowOwner: boolean },
): Promise<AiBudgetAudience> {
  const grants = await resolveReportGrants(event, tx as never, session)
  if (isPlatformAdmin(session.role) || grants.finance) return { kind: 'all', grants }
  if (opts.allowOwner) {
    const owned = await getActiveOwnedCostCentreIds(tx as never, session.teammateId)
    if (owned.length > 0) return { kind: 'owner', unitIds: owned, grants }
  }
  return forbidden('The AI budget is for platform admins, finance report readers and Business Unit owners.')
}
