// why(security): the boundary is that every report-data endpoint enforces effectiveReportGrants; this module is the shared primitive.
import { createError, getHeader, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth, type Session } from '../utils/auth'
import { getDb } from '../db'
import { withRlsContext, rlsRoleFor } from '../db/rls'
import { recordAuditEvent } from '../db/audit'
import { isOrgWideRole, type Role } from '../../shared/auth/roles'
import {
  effectiveReportGrants,
  regionScopeGrant,
  REPORT_ACCESS_PERMISSIONS,
  type ReportAccessPermission,
  type ReportScopeGrants,
} from '../../shared/auth/report-visibility'
import { clientAddress } from '../utils/client-address'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type ReportScopeName = 'region' | 'cost-centre' | 'finance' | 'finops'

export interface ReportScopeOpts {
  width?: 'all-regions' | 'region'
}

function isUnclampedRequest(scope: ReportScopeName, opts?: ReportScopeOpts): boolean {
  return scope === 'finance' || scope === 'finops' || (scope === 'region' && opts?.width === 'all-regions')
}

const PERMISSIONS_CTX_KEY = '__tokenscope_report_access_permissions'

export async function resolveReportPermissions(
  event: H3Event,
  tx: Tx,
  teammateId: string,
): Promise<ReportAccessPermission[]> {
  if (!event.context) event.context = {} as H3Event['context']
  const cached = event.context[PERMISSIONS_CTX_KEY] as ReportAccessPermission[] | undefined
  if (cached) return cached

  const [present] = [
    ...(await tx.execute<{ present: boolean }>(sql`
      SELECT to_regclass('report_access_grant') IS NOT NULL AS present`)),
  ]
  return await readPermissions(event, tx, teammateId, present?.present === true)
}

async function readPermissions(
  event: H3Event,
  tx: Tx,
  teammateId: string,
  tablePresent: boolean,
): Promise<ReportAccessPermission[]> {
  let permissions: ReportAccessPermission[] = []
  if (tablePresent) {
    const rows = await tx.execute<{ permission: string }>(sql`
      SELECT DISTINCT permission FROM report_access_grant
      WHERE teammate_id = ${teammateId}::uuid AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())`)
    const held = new Set([...rows].map((r) => r.permission))
    permissions = REPORT_ACCESS_PERMISSIONS.filter((p) => held.has(p))
  }

  event.context[PERMISSIONS_CTX_KEY] = permissions
  return permissions
}

export async function computeOwnsCostCentre(tx: Tx, teammateId: string): Promise<boolean> {
  const [own] = [
    ...(await tx.execute<{ n: string }>(sql`SELECT (${ownedUnitCountSql(teammateId)}) AS n`)),
  ]
  return Number(own?.n ?? 0) > 0
}

export async function opensOwnedSubtree(tx: Tx, teammateId: string, orgUnitId: string): Promise<boolean> {
  const [row] = [
    ...(await tx.execute<{ ok: boolean }>(sql`SELECT EXISTS (
      SELECT 1 FROM cou_owner co
      JOIN org_unit owned ON owned.id = co.org_unit_id
      JOIN org_unit target ON target.id = ${orgUnitId}::uuid
      WHERE co.teammate_id = ${teammateId}::uuid
        AND co.revoked_at IS NULL AND owned.retired_at IS NULL AND owned.is_cost_owning_unit
        AND target.region_id = owned.region_id AND target.path <@ owned.path) AS ok`)),
  ]
  return row?.ok === true
}

function ownedUnitCountSql(teammateId: string) {
  return sql`SELECT COUNT(*)::text FROM cou_owner co
      JOIN org_unit ou ON ou.id = co.org_unit_id
      WHERE co.teammate_id = ${teammateId}::uuid
        AND co.revoked_at IS NULL AND ou.retired_at IS NULL AND ou.is_cost_owning_unit`
}

export async function resolveReportGrants(
  event: H3Event,
  tx: Tx,
  session: Session,
): Promise<ReportScopeGrants> {
  return (await resolveReportAccess(event, tx, session)).grants
}

export async function resolveReportAccess(
  event: H3Event,
  tx: Tx,
  session: Session,
): Promise<{ grants: ReportScopeGrants; ownsCostCentre: boolean; permissions: ReportAccessPermission[] }> {
  if (!event.context) event.context = {} as H3Event['context']
  const cached = event.context[PERMISSIONS_CTX_KEY] as ReportAccessPermission[] | undefined
  if (cached) {
    const ownsCostCentre = await computeOwnsCostCentre(tx, session.teammateId)
    const grants = effectiveReportGrants({ role: session.role, ownsCostCentre, permissions: cached })
    return { grants, ownsCostCentre, permissions: cached }
  }
  const [row] = [
    ...(await tx.execute<{ present: boolean; n: string }>(sql`
      SELECT to_regclass('report_access_grant') IS NOT NULL AS present,
             (${ownedUnitCountSql(session.teammateId)}) AS n`)),
  ]
  const ownsCostCentre = Number(row?.n ?? 0) > 0
  const permissions = await readPermissions(event, tx, session.teammateId, row?.present === true)
  return { grants: effectiveReportGrants({ role: session.role, ownsCostCentre, permissions }), ownsCostCentre, permissions }
}

// why(security): ownerOnly makes an org-wide role at baseline use the ownership arm alone; the subtree predicate is always true for global-finops.
export function costCentreScopeOpts(
  session: Pick<Session, 'role'>,
  grants: Pick<ReportScopeGrants, 'costCentre'>,
): { unbounded: boolean; ownerOnly: boolean } {
  return {
    unbounded: grants.costCentre === 'all',
    ownerOnly: isOrgWideRole(session.role) && grants.costCentre === 'owned-or-subtree',
  }
}

// why(rbac): the one place that says who opens each scope; a page with its own rule adds a scope name and a case here.
function scopePermitted(
  scope: ReportScopeName,
  { grants }: { role: Role; grants: ReportScopeGrants },
  opts?: ReportScopeOpts,
): boolean {
  switch (scope) {
    case 'finance':
      return grants.finance === true
    case 'finops':
      return grants.finops === true
    case 'region': {
      const rg = regionScopeGrant(grants)
      return opts?.width === 'all-regions' ? rg.allRegions : rg.tab
    }
    case 'cost-centre':
      return grants.costCentre !== false
  }
}

export async function requireReportScope(
  event: H3Event,
  tx: Tx,
  scope: ReportScopeName,
  opts?: ReportScopeOpts,
): Promise<{ session: Session; grants: ReportScopeGrants }> {
  const session = await requireAuth(event)
  const { grants, ownsCostCentre, permissions } = await resolveReportAccess(event, tx, session)

  if (!scopePermitted(scope, { role: session.role, grants }, opts)) {
    if (isUnclampedRequest(scope, opts)) {
      try {
        // why(security): the deny audit is written on a separate connection so it survives the 403 rollback.
        await withRlsContext(
          getDb(),
          {
            userRegionId: session.regionId,
            userOrgPath: session.orgPath,
            userRole: rlsRoleFor(session.role),
            userTeammateId: session.teammateId,
          },
          (auditTx) => recordAuditEvent(auditTx as unknown as Tx, {
          eventType: 'report-scope-denied',
          actorTeammateId: session.teammateId,
          subjectKind: 'report-scope',
          subjectId: null,
          payload: {
            scope,
            ...(opts?.width ? { width: opts.width } : {}),
            permissions,
            role: session.role,
            ownsCostCentre,
            grants,
            ...(session.impersonatorOid ? { impersonatorOid: session.impersonatorOid } : {}),
            ...(session.impersonatorEmail ? { impersonatorEmail: session.impersonatorEmail } : {}),
          },
          ipAddress: clientAddress(event) ?? null,
          userAgent: getHeader(event, 'user-agent') ?? null,
          }),
        )
      } catch (err) {
        consola.error('[SECURITY-AUDIT-WRITE-FAILED] report-scope deny-audit write failed', {
          scope,
          ...(opts?.width ? { width: opts.width } : {}),
          actorTeammateId: session.teammateId,
          ...(session.impersonatorOid ? { impersonatorOid: session.impersonatorOid } : {}),
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/forbidden',
        title: 'Forbidden',
        status: 403,
        detail:
          scope === 'region' && opts?.width === 'all-regions'
            ? "The whole-company ('All regions') width of the 'region' report scope requires an active 'operational' report access grant, which you do not hold."
            : scope === 'finance'
              ? "The 'finance' report scope requires an active 'finance' report access grant, which you do not hold."
              : scope === 'finops'
                ? "The FinOps area requires an active 'finops' report access grant, which you do not hold."
                : `Your report access does not include the '${scope}' scope.`,
      },
    })
  }

  return { session, grants }
}
