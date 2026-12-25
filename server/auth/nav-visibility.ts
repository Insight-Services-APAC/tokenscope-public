import type { H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { isPlatformAdmin, isReportingRole, type Role } from '../../shared/auth/roles'
import { effectiveReportGrants } from '../../shared/auth/report-visibility'
import { UNASSIGNED_REGION_CODE } from '../../shared/placement/holding-nodes'
import { holdingRegionMatters, reportTabsFor } from '../../shared/nav/report-tabs'
import type { Session } from '../utils/auth'
import { isPreviewOn } from '../db/preview-features'
import { computeOwnsCostCentre, resolveReportPermissions } from './report-scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface ReportingNav {
  visible: boolean
  scope: 'cost-centre' | null
}

// why(invariant): managers, admins and platform admins always hold the Business Unit or whole-company tab, so the role alone answers and no query is needed.
export function reportingNavFromRoleAlone(role: string | null | undefined): ReportingNav | null {
  return isReportingRole(role) ? { visible: true, scope: null } : null
}

// why(rbac): menu and page gate only, read from the same grants requireFinops enforces; owning a Business Unit never opens the FinOps area.
export async function resolveFinopsNav(event: H3Event, tx: Tx, session: Pick<Session, 'teammateId' | 'role'>): Promise<boolean> {
  if (isPlatformAdmin(session.role)) return true
  const permissions = await resolveReportPermissions(event, tx, session.teammateId)
  return effectiveReportGrants({ role: session.role, ownsCostCentre: false, permissions }).finops
}

export async function isInHoldingRegion(tx: Tx, regionId: string | null | undefined): Promise<boolean> {
  if (!regionId) return true
  const [row] = [
    ...(await tx.execute<{ code: string }>(sql`SELECT code FROM region WHERE id = ${regionId}::uuid LIMIT 1`)),
  ]
  return !row || row.code === UNASSIGNED_REGION_CODE
}

async function hasReportsOwn(tx: Tx, teammateId: string): Promise<boolean> {
  const [row] = [
    ...(await tx.execute<{ reports: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM reporting_line k WHERE k.parent_oid = t.entra_oid) AS reports
        FROM teammate t WHERE t.id = ${teammateId}::uuid`)),
  ]
  return row?.reports === true
}

export async function resolveReportingNav(
  event: H3Event,
  tx: Tx,
  teammateId: string,
  role: string | null | undefined,
  regionId?: string | null,
): Promise<ReportingNav> {
  const byRole = reportingNavFromRoleAlone(role)
  if (byRole) return byRole

  const owns = await computeOwnsCostCentre(tx, teammateId)
  const permissions = await resolveReportPermissions(event, tx, teammateId)
  const grants = effectiveReportGrants({ role: (role ?? 'developer') as Role, ownsCostCentre: owns, permissions })
  const tabs = reportTabsFor({
    grants,
    ownsCostCentre: owns,
    platformAdmin: isPlatformAdmin(role ?? ''),
    aiBudgetSwitchOn: await isPreviewOn(tx, 'ai-budget'),
    inHoldingRegion: holdingRegionMatters(grants) ? await isInHoldingRegion(tx, regionId) : false,
  })

  // why(rbac): "My team" on Reporting is open to anyone with people under them, so the menu must lead there with no report tab at all.
  const visible = tabs.length > 0 || (await hasReportsOwn(tx, teammateId))
  return { visible, scope: owns && tabs.includes('cost-centre') ? 'cost-centre' : null }
}
