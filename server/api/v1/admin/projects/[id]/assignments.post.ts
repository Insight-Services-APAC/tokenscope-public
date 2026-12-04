import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { assertProjectScopeOrManager, loadProjectTarget } from '../../../../../auth/project-authority'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { ensureRealIdentity } from '../../../../../auth/ensure-real-identity'
import { assertDirectoryIdentityPickable, provisionDirectoryTeammate } from '../../../../../auth/provision-directory-teammate'
import { loadDirectoryExclusionPatterns } from '../../../../../utils/directory-exclusions'
import { getDirectoryUserByOid } from '../../../../../azure/directory'
import { projectAssignment } from '../../../../../../drizzle/schema'
import { lockProjectRowAt } from '../../../../../projects/last-manager'
import { assertDaysNotArchived, lockArchiveFloor } from '../../../../../usage/archive-guard'
import { requestClock } from '../../../../../utils/request-clock'
import { clientAddress } from '../../../../../utils/client-address'
import { notify } from '../../../../../alerts'
import { PROJECT_NAME_MAX, cleanDisplayText } from '../../../../../../shared/schemas/display-text'

const Body = z
  .object({
    teammate_id: z.string().uuid().optional(),
    oid: z.string().trim().min(1).max(200).optional(),
    role: z.enum(['manager', 'member']).default('member'),
  })
  .refine((b) => (b.teammate_id ? 1 : 0) + (b.oid ? 1 : 0) === 1, {
    message: 'Provide exactly one of teammate_id or oid',
  })

export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const hasOrgRole = isPlatformAdmin(caller.role) || caller.role === 'manager' || caller.role === 'admin'
  if (body.oid && !hasOrgRole) throw pmCannotProvision()

  const dir = body.oid ? await getDirectoryUserByOid(body.oid) : null
  if (body.oid && !dir) {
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
  return await withRequestRls(event, async (tx) => {
    await lockArchiveFloor(tx)
    if (dir) assertDirectoryIdentityPickable(dir, await loadDirectoryExclusionPatterns(tx))
    const target = await loadProjectTarget(tx, id)
    if (!target) {
      throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    }
    const lockedAt = await lockProjectRowAt(tx, id, requestClock(event).now)
    const via = await assertProjectScopeOrManager(event, tx, target, lockedAt)
    if (via === 'project-manager') {
      if (dir) throw pmCannotProvision()
      const [tm] = await tx.execute<{ entra_oid: string }>(sql`
        SELECT entra_oid FROM teammate WHERE id = ${body.teammate_id!}::uuid LIMIT 1
      `)
      if (tm && (tm.entra_oid.startsWith('bill:') || tm.entra_oid.startsWith('provisional:'))) {
        throw pmCannotProvision()
      }
    }
    const projRows = await tx.execute<{ region_id: string; cou_id: string; code: string; display_name: string }>(sql`
      SELECT p.region_id::text AS region_id, p.cost_owning_unit_id::text AS cou_id, p.code, p.display_name
      FROM project p
      WHERE p.id = ${id}::uuid
      LIMIT 1
    `)
    const proj = [...projRows][0]!

    let member: { teammateId: string; email: string; displayName: string | null; adopted: boolean; provisioned: boolean }
    if (dir) {
      const p = await provisionDirectoryTeammate(tx, dir, caller.teammateId, {
        regionId: proj.region_id,
        fallbackOrgUnitId: proj.cou_id,
        via: 'project-assign',
      })
      member = { teammateId: p.teammateId, email: p.email, displayName: p.displayName, adopted: p.adopted, provisioned: p.provisioned }
    } else {
      const resolved = await ensureRealIdentity(tx, body.teammate_id!, caller.teammateId, 'project-assign')
      member = { teammateId: resolved.teammateId, email: resolved.email, displayName: resolved.displayName, adopted: resolved.adopted, provisioned: false }
    }

    const open = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM project_assignment
      WHERE project_id = ${id}::uuid AND teammate_id = ${member.teammateId}::uuid AND upper_inf(effective)
      LIMIT 1
    `)
    if ([...open][0]) {
      throw createError({ statusCode: 409, statusMessage: 'Teammate already assigned to this project' })
    }

    const nowIso = new Date().toISOString()
    await assertDaysNotArchived(tx, [nowIso.slice(0, 10)])
    const [row] = await tx
      .insert(projectAssignment)
      .values({
        projectId: id,
        teammateId: member.teammateId,
        effective: `[${nowIso},)`,
        role: body.role,
        source: 'manual',
      })
      .returning({ id: projectAssignment.id })

    await recordAuditEvent(tx, {
      eventType: 'project-member-added',
      actorTeammateId: caller.teammateId,
      subjectKind: 'project',
      subjectId: id,
      payload: {
        teammate_id: member.teammateId,
        email: member.email,
        role: body.role,
        identity_adopted: member.adopted,
        provisioned_from_directory: member.provisioned,
        via,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    // why(invariant): a person who adds themselves already knows; only someone added by another person is told. One notice per assignment, so being added again later is told again.
    if (member.teammateId !== caller.teammateId) {
      const adder = cleanDisplayText(caller.displayName || caller.email, 120)
      await notify(tx, 'added-to-project', member.teammateId, `project-member:${row!.id}`, {
        line: `${adder} added you to ${proj.code}`,
        href: `/projects/${encodeURIComponent(proj.code)}`,
        project: proj.code,
        projectName: cleanDisplayText(proj.display_name, PROJECT_NAME_MAX),
        addedByName: adder,
        role: body.role,
        relatedEntityKind: 'project',
        relatedEntityId: id,
      })
    }

    return {
      id: row!.id,
      teammate_id: member.teammateId,
      email: member.email,
      display_name: member.displayName,
      role: body.role,
      identity_adopted: member.adopted,
      provisioned: member.provisioned,
    }
  })
})

function pmCannotProvision() {
  return createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/project-authority',
      title: 'Only an admin can add this person',
      status: 403,
      detail:
        'As the project manager you can add people who already use TokenScope. Ask an admin to add someone from the directory.',
    },
  })
}
