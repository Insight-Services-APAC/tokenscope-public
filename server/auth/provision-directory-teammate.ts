// why(security): the caller resolves the oid server-side; a client-supplied email or display name is never trusted.
// why(security): a secondary-account pick is refused (422); owners are matched by oid against Graph manager edges to the primary account.
import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { DirectoryUser } from '../azure/directory'
import { isExcludedUpn } from '../utils/directory-exclusions'
import { recordAuditEvent } from '../db/audit'
import { unplacedOrgUnitIdForRegion } from './placement-home'
import { restoreRemovedByEmail, restoreRemovedByOid } from '../identity/removed-person'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface ProvisionedDirectoryTeammate {
  teammateId: string
  email: string
  displayName: string | null
  regionId: string
  provisioned: boolean
  adopted: boolean
}

export interface ProvisionDirectoryTeammateOpts {
  regionId: string
  fallbackOrgUnitId: string
  via: string
}

const IDENTITY_UNIQUES = ['teammate_entra_oid_key', 'teammate_email_unique_real']
function isIdentityUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e != null && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (typeof e === 'object' && 'code' in e && (e as { code?: string }).code === '23505') {
      const constraint = (e as { constraint_name?: string }).constraint_name
      return constraint != null && IDENTITY_UNIQUES.includes(constraint)
    }
  }
  return false
}

interface TeammateRow extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
  region_id: string
  entra_oid: string
  is_active: boolean
}
const select = sql`SELECT id::text AS id, email, display_name, region_id::text AS region_id,
  entra_oid, is_active FROM teammate`

function assertAssignable(row: TeammateRow): void {
  if (!row.is_active) {
    throw createError({ statusCode: 422, statusMessage: 'Directory user is not an active teammate' })
  }
}

function identityCollision(detail: string): never {
  throw createError({
    statusCode: 409,
    statusMessage: 'Identity collision',
    data: {
      type: 'https://tokenscope.example.com/errors/identity-collision',
      title: 'Identity collision',
      status: 409,
      detail,
    },
  })
}

export function assertDirectoryIdentityPickable(dir: DirectoryUser, patterns: string[]): void {
  if (!isExcludedUpn(dir.upn, patterns)) return
  throw createError({
    statusCode: 422,
    statusMessage: 'Excluded directory identity',
    data: {
      type: 'https://tokenscope.example.com/errors/excluded-identity',
      title: 'Excluded directory identity',
      status: 422,
      detail: `${dir.upn ?? dir.email} matches a directory-exclusion pattern (privileged/service accounts are not assignable). Assign the person's standard account instead.`,
    },
  })
}

export async function provisionDirectoryTeammate(
  tx: Tx,
  dir: DirectoryUser,
  actorTeammateId: string,
  opts: ProvisionDirectoryTeammateOpts,
): Promise<ProvisionedDirectoryTeammate> {
  const placementUnit = await unplacedOrgUnitIdForRegion(tx, opts.regionId)
  const returning = { email: dir.email, displayName: dir.displayName }
  await restoreRemovedByOid(tx, dir.oid, returning)
  await restoreRemovedByEmail(tx, returning, 'placeholder-only')

  for (let attempt = 0; attempt < 2; attempt++) {
    const byOid = [...(await tx.execute<TeammateRow>(sql`${select} WHERE entra_oid = ${dir.oid} LIMIT 1`))][0]
    if (byOid) {
      assertAssignable(byOid)
      return { teammateId: byOid.id, email: byOid.email, displayName: byOid.display_name, regionId: byOid.region_id, provisioned: false, adopted: false }
    }

    let adoptee: TeammateRow | undefined
    try {
      await tx.transaction(async (sp) => {
        const adoptedRows = await sp.execute<TeammateRow>(sql`
          UPDATE teammate SET entra_oid = ${dir.oid}, source = 'directory',
            display_name = COALESCE(display_name, ${dir.displayName}), last_sync_at = now()
          WHERE lower(email) = lower(${dir.email}) AND NOT provisional AND entra_oid LIKE 'bill:%'
            AND is_active = TRUE
          RETURNING id::text AS id, email, display_name, region_id::text AS region_id, entra_oid, is_active
        `)
        adoptee = [...adoptedRows][0]
      })
    } catch (err) {
      if (!isIdentityUniqueViolation(err)) throw err
      continue
    }
    if (adoptee) {
      await recordAuditEvent(tx, {
        eventType: 'teammate-directory-adopted',
        actorTeammateId,
        subjectKind: 'teammate',
        subjectId: adoptee.id,
        payload: { oid: dir.oid, email: adoptee.email, via: opts.via },
      })
      return { teammateId: adoptee.id, email: adoptee.email, displayName: adoptee.display_name, regionId: adoptee.region_id, provisioned: false, adopted: true }
    }

    // why(security): a real-oid row holding the email resolves only if both true mail attributes match; UPN equality is not identity.
    const collider = [...(await tx.execute<TeammateRow>(sql`
      ${select} WHERE lower(email) = lower(${dir.email}) AND NOT provisional LIMIT 1
    `))][0]
    if (collider) {
      if (collider.entra_oid.startsWith('bill:') || collider.entra_oid.startsWith('provisional:')) {
        throw createError({
          statusCode: 422,
          statusMessage: 'Unresolvable placeholder identity',
          data: {
            type: 'https://tokenscope.example.com/errors/placeholder-identity',
            title: 'Unresolvable placeholder identity',
            status: 422,
            detail: `${collider.email} is held by an inactive or unconfirmed placeholder record. Resolve that teammate record before assigning.`,
          },
        })
      }
      identityCollision(
        `${dir.email} is already held by a different directory identity. Resolve the duplicate teammate before assigning.`,
      )
    }

    let inserted: TeammateRow | undefined
    try {
      await tx.transaction(async (sp) => {
        const insRows = await sp.execute<TeammateRow>(sql`
          INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, source, signed_in_at)
          VALUES (${dir.oid}, ${dir.email}, ${dir.displayName}, 'developer', ${opts.regionId}::uuid, ${placementUnit}::uuid, 'directory', NULL)
          ON CONFLICT (entra_oid) DO NOTHING
          RETURNING id::text AS id, email, display_name, region_id::text AS region_id, entra_oid, is_active
        `)
        inserted = [...insRows][0]
      })
    } catch (err) {
      if (!isIdentityUniqueViolation(err)) throw err
      continue
    }
    if (!inserted) continue

    await recordAuditEvent(tx, {
      eventType: 'teammate-provisioned',
      actorTeammateId,
      subjectKind: 'teammate',
      subjectId: inserted.id,
      payload: { oid: dir.oid, email: dir.email, source: 'directory', via: opts.via },
    })
    return { teammateId: inserted.id, email: inserted.email, displayName: inserted.display_name, regionId: inserted.region_id, provisioned: true, adopted: false }
  }

  identityCollision(
    `${dir.email} changed concurrently while provisioning (another sign-in or placement worker). Retry the assignment.`,
  )
}
