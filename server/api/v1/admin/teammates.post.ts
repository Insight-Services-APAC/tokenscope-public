import { createError, getHeader } from 'h3'
import { readValidated } from '../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../auth/rbac'
import { canAssignRole } from '../../../auth/admin-guards'
import { assertSameOrigin } from '../../../auth/csrf'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { assertOrgUnitInRegion } from '../../../db/org-units'
import { teammate } from '../../../../drizzle/schema'
import { getDirectoryUserByOid } from '../../../azure/directory'
import { assertDirectoryIdentityPickable } from '../../../auth/provision-directory-teammate'
import { loadDirectoryExclusionPatterns } from '../../../utils/directory-exclusions'
import { ROLES, isUngrantableRole, roleLabel } from '../../../../shared/auth/roles'
import {
  PLACEMENT_AUDIT_EVENT,
  PLACEMENT_PROVENANCE_AUDIT_EVENT,
  stripProvenanceKeys,
} from '../../../reconciliation/placement-provenance'
import {
  TEAMMATE_DIRECTORY_ADOPTED_EVENT,
  TEAMMATE_PROVISIONED_EVENT,
} from '../../../reconciliation/placement-manual'
import { followPlacement } from '../../../utils/device-lifecycle'
import { findRemovedByOid, restoreOrRefuse, restoreRemovedByEmail } from '../../../identity/removed-person'
import { defineDecisionWritingHandler } from '../../../reconciliation/open-decisions-refresh'
import { clientAddress } from '../../../utils/client-address'

const TEAMMATE_RESTORED_EVENT = 'teammate-personal-fields-restored'

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e != null && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (typeof e === 'object' && 'code' in e && (e as { code?: string }).code === '23505') return true
  }
  return false
}

const Body = z.object({
  oid: z.string().trim().min(1).max(200),
  region_id: z.string().uuid(),
  org_unit_id: z.string().uuid(),
  role: z.enum(ROLES),
})

export default defineDecisionWritingHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)

  // why(rbac): checked before any region work so a region admin cannot mint a role above their own.
  if (!canAssignRole(caller.role, body.role)) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/role-grant',
        title: 'Role grant not permitted',
        status: 403,
        detail: isUngrantableRole(body.role)
          ? `${roleLabel(body.role)} can no longer be granted.`
          : `${roleLabel(caller.role)} cannot grant ${roleLabel(body.role)}. Only an Admin can grant that role.`,
      },
    })
  }

  await requireRegionScope(event, body.region_id)

  const dir = await getDirectoryUserByOid(body.oid)
  if (!dir) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Directory user not found',
      data: {
        type: 'https://tokenscope.example.com/errors/directory-user',
        title: 'Directory user not found',
        status: 404,
        detail: 'No Entra directory user matches that object id.',
      },
    })
  }

  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    assertDirectoryIdentityPickable(dir, await loadDirectoryExclusionPatterns(tx))

    await assertOrgUnitInRegion(tx, {
      orgUnitId: body.org_unit_id,
      regionId: body.region_id,
      mustBeActive: true,
      statusMessage: 'org_unit_id is not an active org unit in this region',
    })

    const returning = { email: dir.email, displayName: dir.displayName }
    const removed = await findRemovedByOid(tx, dir.oid)
    if (removed) {
      // why(rbac): the returning person's row keeps its own region, so the caller must hold that region, not only the one in the request
      await requireRegionScope(event, removed.regionId)
      await restoreOrRefuse(tx, removed.id, returning)
      await recordAuditEvent(tx, {
        eventType: TEAMMATE_RESTORED_EVENT,
        actorTeammateId: caller.teammateId,
        subjectKind: 'teammate',
        subjectId: removed.id,
        payload: { oid: dir.oid, email: dir.email, via: 'admin-teammates-post' },
        ipAddress: ip,
        userAgent: ua,
      })
      return {
        id: removed.id,
        oid: dir.oid,
        email: dir.email,
        display_name: dir.displayName,
        role: removed.role,
        region_id: removed.regionId,
        org_unit_id: removed.orgUnitId,
        created: false,
        adopted: false,
        restored: true,
      }
    }
    await restoreRemovedByEmail(tx, returning, 'placeholder-only')

    let adopteeId: string | undefined
    let previous: { region_id: string; org_unit_id: string; role: string } | undefined
    try {
      await tx.transaction(async (sp) => {
        const [placeholder] = await sp.execute<{
          id: string
          region_id: string
          org_unit_id: string
          role: string
          placed: boolean
        }>(sql`
          SELECT t.id::text AS id, t.region_id::text AS region_id, t.org_unit_id::text AS org_unit_id, t.role,
                 (t.metadata ? 'placedVia' OR EXISTS (
                    SELECT 1 FROM audit_event a
                    WHERE a.subject_kind = 'teammate' AND a.subject_id = t.id
                      AND a.event_type IN (${PLACEMENT_AUDIT_EVENT}, ${PLACEMENT_PROVENANCE_AUDIT_EVENT}, 'teammate-region-reassigned')
                 )) AS placed
          FROM teammate t
          WHERE lower(t.email) = lower(${dir.email}) AND NOT t.provisional AND t.entra_oid LIKE 'bill:%'
            AND t.is_active = TRUE
          FOR UPDATE OF t
        `)
        if (!placeholder) return
        if (placeholder.placed) await requireRegionScope(event, placeholder.region_id)
        const adopted = await sp.execute<{ id: string }>(sql`
          UPDATE teammate SET entra_oid = ${dir.oid}, source = 'directory',
            role = ${body.role}, region_id = ${body.region_id}::uuid, org_unit_id = ${body.org_unit_id}::uuid,
            display_name = COALESCE(display_name, ${dir.displayName}), last_sync_at = now(),
            metadata = (coalesce(metadata, '{}'::jsonb) ${stripProvenanceKeys()})
          WHERE id = ${placeholder.id}::uuid
          RETURNING id::text AS id
        `)
        adopteeId = [...adopted][0]?.id
        previous = placeholder
        if (adopteeId) await followPlacement(sp as never, adopteeId)
      })
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      adopteeId = undefined
    }
    if (adopteeId) {
      await recordAuditEvent(tx, {
        eventType: TEAMMATE_DIRECTORY_ADOPTED_EVENT,
        actorTeammateId: caller.teammateId,
        subjectKind: 'teammate',
        subjectId: adopteeId,
        payload: {
          oid: dir.oid,
          email: dir.email,
          via: 'admin-teammates-post',
          role: body.role,
          region_id: body.region_id,
          org_unit_id: body.org_unit_id,
          previous_role: previous?.role ?? null,
          previous_region_id: previous?.region_id ?? null,
          previous_org_unit_id: previous?.org_unit_id ?? null,
        },
        ipAddress: ip,
        userAgent: ua,
      })
      return {
        id: adopteeId,
        oid: dir.oid,
        email: dir.email,
        display_name: dir.displayName,
        role: body.role,
        region_id: body.region_id,
        org_unit_id: body.org_unit_id,
        created: false,
        adopted: true,
      }
    }

    let inserted: { id: string }[]
    try {
      inserted = await tx.transaction(async (sp) =>
        sp
          .insert(teammate)
          .values({
            entraOid: dir.oid,
            email: dir.email,
            displayName: dir.displayName,
            role: body.role,
            regionId: body.region_id,
            orgUnitId: body.org_unit_id,
            source: 'directory',
            signedInAt: null,
          })
          .onConflictDoNothing({ target: teammate.entraOid })
          .returning({ id: teammate.id }),
      )
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      throw createError({
        statusCode: 409,
        statusMessage: 'Identity collision',
        data: {
          type: 'https://tokenscope.example.com/errors/identity-collision',
          title: 'Identity collision',
          status: 409,
          detail: `${dir.email} is already held by another identity (their other Entra account or an unresolved record). Assign them via the Business Unit / project flows (which resolve dual identities), or resolve the duplicate from the Users table.`,
        },
      })
    }

    const row = inserted[0]
    if (!row) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Teammate already provisioned',
        data: {
          type: 'https://tokenscope.example.com/errors/teammate-exists',
          title: 'Already a teammate',
          status: 409,
          detail: `${dir.email} is already a teammate. Change their placement from the Users table.`,
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: TEAMMATE_PROVISIONED_EVENT,
      actorTeammateId: caller.teammateId,
      subjectKind: 'teammate',
      subjectId: row.id,
      payload: {
        oid: dir.oid,
        email: dir.email,
        role: body.role,
        region_id: body.region_id,
        org_unit_id: body.org_unit_id,
        source: 'directory',
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: row.id,
      oid: dir.oid,
      email: dir.email,
      display_name: dir.displayName,
      role: body.role,
      region_id: body.region_id,
      org_unit_id: body.org_unit_id,
      created: true,
      adopted: false,
    }
  })
})
