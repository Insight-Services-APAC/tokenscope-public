// why(security): a provisional placeholder is refused (422); an unconfirmed claimed email is never laundered into a real identity.
import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { getDirectoryUserByMailOrUpn, type DirectoryUser } from '../azure/directory'
import { recordAuditEvent } from '../db/audit'
import { restoreRemovedByOid } from '../identity/removed-person'

type Tx = PostgresJsDatabase<Record<string, unknown>>
export type DirLookup = (email: string) => Promise<DirectoryUser | null>

export interface ResolvedIdentity {
  teammateId: string
  email: string
  displayName: string | null
  regionId: string
  adopted: boolean
}

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e != null && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (typeof e === 'object' && 'code' in e && (e as { code?: string }).code === '23505') return true
  }
  return false
}

interface TeammateRow extends Record<string, unknown> {
  id: string; email: string; display_name: string | null; region_id: string
  entra_oid: string; is_active: boolean; revoked_at: string | null
}
const select = sql`SELECT id::text AS id, email, display_name, region_id::text AS region_id,
  entra_oid, is_active, revoked_at::text AS revoked_at FROM teammate`

// why(security): a row known only from a bill, or from an unconfirmed install, is an address and not yet an account.
export function isUntiedOid(oid: string): boolean {
  return oid.startsWith('bill:') || oid.startsWith('provisional:')
}

function assertAssignable(row: TeammateRow): void {
  if (!row.is_active) {
    throw createError({ statusCode: 422, statusMessage: 'Teammate is not active' })
  }
}
const toResolved = (r: TeammateRow, adopted: boolean): ResolvedIdentity =>
  ({ teammateId: r.id, email: r.email, displayName: r.display_name, regionId: r.region_id, adopted })

export async function ensureRealIdentity(
  tx: Tx,
  teammateId: string,
  actorTeammateId: string,
  via: string,
  lookup: DirLookup = getDirectoryUserByMailOrUpn,
): Promise<ResolvedIdentity> {
  const t = [...(await tx.execute<TeammateRow>(sql`${select} WHERE id = ${teammateId}::uuid LIMIT 1`))][0]
  if (!t) throw createError({ statusCode: 404, statusMessage: 'Teammate not found' })
  assertAssignable(t)

  if (!isUntiedOid(t.entra_oid)) {
    return toResolved(t, false)
  }
  if (t.entra_oid.startsWith('provisional:')) {
    throw createError({
      statusCode: 422,
      statusMessage: 'Unconfirmed identity',
      data: {
        type: 'https://tokenscope.example.com/errors/unconfirmed-identity',
        title: 'Unconfirmed identity',
        status: 422,
        detail: `${t.email} connected a device but has never signed in, so their address is not confirmed. They must sign in once before they can be given a role or access.`,
      },
    })
  }

  const dir = await lookup(t.email)
  if (!dir) {
    throw createError({
      statusCode: 422,
      statusMessage: 'Directory identity not found',
      data: {
        type: 'https://tokenscope.example.com/errors/directory-identity',
        title: 'Directory identity not found',
        status: 422,
        detail: `No single Entra directory user matches ${t.email}. This person can't be given a role or access until they appear in the directory or sign in once.`,
      },
    })
  }

  await restoreRemovedByOid(tx, dir.oid, { email: dir.email, displayName: dir.displayName })

  // why(security): merge onto an existing real teammate only for the same human; a different email is a collision, never a silent retarget.
  const existing = [...(await tx.execute<TeammateRow>(sql`${select} WHERE entra_oid = ${dir.oid} LIMIT 1`))][0]
  if (existing && existing.id !== t.id) {
    if (existing.email.toLowerCase() !== t.email.toLowerCase()) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Identity collision',
        data: {
          type: 'https://tokenscope.example.com/errors/identity-collision',
          title: 'Identity collision',
          status: 409,
          detail: `The directory identity for ${t.email} is already held by a different teammate. Resolve the duplicate before assigning.`,
        },
      })
    }
    assertAssignable(existing)
    await recordAuditEvent(tx, {
      eventType: 'teammate-identity-merged', actorTeammateId, subjectKind: 'teammate', subjectId: existing.id,
      payload: { oid: dir.oid, email: t.email, merged_from: t.id, via },
    })
    return toResolved(existing, false)
  }

  try {
    await tx.transaction(async (sp) => {
      await sp.execute(sql`
        UPDATE teammate SET entra_oid = ${dir.oid}, source = 'directory',
          display_name = COALESCE(display_name, ${dir.displayName}), last_sync_at = now()
        WHERE id = ${t.id}::uuid`)
    })
  } catch (err) {
    if (isUniqueViolation(err)) {
      const racer = [...(await tx.execute<TeammateRow>(sql`${select} WHERE entra_oid = ${dir.oid} LIMIT 1`))][0]
      if (racer && racer.id !== t.id && racer.email.toLowerCase() === t.email.toLowerCase()) {
        assertAssignable(racer)
        await recordAuditEvent(tx, {
          eventType: 'teammate-identity-merged', actorTeammateId, subjectKind: 'teammate', subjectId: racer.id,
          payload: { oid: dir.oid, email: t.email, merged_from: t.id, via, reason: 'race' },
        })
        return toResolved(racer, false)
      }
    }
    throw err
  }

  await recordAuditEvent(tx, {
    eventType: 'teammate-directory-adopted', actorTeammateId, subjectKind: 'teammate', subjectId: t.id,
    payload: { oid: dir.oid, email: t.email, via },
  })
  return { teammateId: t.id, email: t.email, displayName: t.display_name ?? dir.displayName, regionId: t.region_id, adopted: true }
}

// why(security): for a right kept on this very row: tie it to its directory account, and refuse when that account already has another row.
export async function tieRowToAccount(tx: Tx, teammateId: string, actorTeammateId: string, via: string): Promise<void> {
  const real = await ensureRealIdentity(tx, teammateId, actorTeammateId, via)
  if (real.teammateId === teammateId) return
  throw createError({
    statusCode: 409,
    statusMessage: 'Identity collision',
    data: {
      type: 'https://tokenscope.example.com/errors/identity-collision',
      title: 'Identity collision',
      status: 409,
      detail: `${real.email} already has an account under another entry in the list. Use that entry instead.`,
    },
  })
}
