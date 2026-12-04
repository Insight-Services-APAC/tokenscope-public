import { createError } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { eq, sql } from 'drizzle-orm'
import * as schema from '../../drizzle/schema'
import { isRole, type Role } from '../../shared/auth/roles'
import { recordAuditEvent } from '../db/audit'
import { isExcludedUpn, loadDirectoryExclusionPatterns } from '../utils/directory-exclusions'
import { pinJitHome, resolveJitPlacement, type JitPlacementOptions } from './jit-placement'
import { markSignedInBestEffort } from './first-use'
import { getDirectoryUserByMailOrUpnStrict } from '../azure/directory'
import type { DirLookup } from './ensure-real-identity'
import { findRemovedByEmail, restoreOrRefuse, restoreRemovedByEmail } from '../identity/removed-person'

function getBootstrapAdminEmail(): string {
  return process.env.NUXT_BOOTSTRAP_ADMIN_EMAIL?.toLowerCase().trim() ?? ''
}

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e != null && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    if (typeof e === 'object' && 'code' in e && (e as { code?: string }).code === '23505') return true
  }
  return false
}

export interface OidcClaims {
  oid: string
  email: string
  name?: string
  upn?: string
}

export interface ResolvedTeammate {
  teammateId: string
  email: string
  displayName: string
  role: Role
  regionId: string
  orgPath: string
  revokedAt: Date | null
  isActive: boolean
  created: boolean
}

export async function resolveOrCreateTeammate(
  db: PostgresJsDatabase<typeof schema>,
  claims: OidcClaims,
  placementOpts: JitPlacementOptions = {},
  lookup: DirLookup = getDirectoryUserByMailOrUpnStrict,
): Promise<ResolvedTeammate> {
  const loaded = await loadTeammateByOid(db, claims.oid, { email: claims.email, displayName: claims.name ?? null })
  if (loaded) {
    const { signedIn, ...existing } = loaded
    if (!signedIn) await markSignedInBestEffort(db, existing.teammateId)
    return { ...existing, created: false }
  }

  // why(security): a privileged or service account matching an exclusion pattern must never become a teammate, checked before role resolution.
  const patterns = await loadDirectoryExclusionPatterns(db)
  const noUpn = patterns.length > 0 && !claims.upn?.trim()
  if (noUpn) {
    await recordAuditEvent(db, {
      eventType: 'teammate-jit-no-upn',
      actorSystem: 'oidc-callback',
      subjectKind: 'teammate',
      subjectId: null,
      payload: { oid: claims.oid, email: claims.email },
    })
  }
  if (noUpn || isExcludedUpn(claims.upn, patterns)) {
    await recordAuditEvent(db, {
      eventType: 'teammate-jit-excluded',
      actorSystem: 'oidc-callback',
      subjectKind: 'teammate',
      subjectId: null,
      payload: { oid: claims.oid, upn: claims.upn ?? null, email: claims.email },
    })
    throw createError({
      statusCode: 403,
      statusMessage: 'Excluded identity',
      data: {
        type: 'https://tokenscope.example.com/errors/excluded-identity',
        title: 'Excluded identity',
        status: 403,
        detail: noUpn
          ? "The sign-in token carries no user principal name, so TokenScope can't check it against the directory's exclusions. Ask your directory admin to include the UPN claim."
          : `${claims.upn ?? claims.email} is a privileged/service account and cannot be used with TokenScope. Sign in with your standard account.`,
      },
    })
  }

  // why(security): the email claim is not proof; adoption and the bootstrap admin need the directory to map that mail/UPN to this oid.
  let mailVerified: boolean | undefined
  const verifyMail = async (): Promise<boolean> => {
    if (mailVerified === undefined) {
      try {
        mailVerified = (await lookup(claims.email))?.oid === claims.oid
      } catch (err) {
        throw createError({
          statusCode: 503,
          statusMessage: 'Directory unavailable',
          data: {
            type: 'https://tokenscope.example.com/errors/directory-unavailable',
            title: 'Directory unavailable',
            status: 503,
            detail: "TokenScope couldn't confirm your account with the directory. Try again in a few minutes.",
          },
          cause: err,
        })
      }
    }
    return mailVerified
  }
  const returning = { email: claims.email, displayName: claims.name ?? null, oid: claims.oid }
  // why(security): restoring writes the claimed email back onto a removed placeholder, so it waits for the directory to confirm that email is this person's.
  if ((await findRemovedByEmail(db, returning, 'placeholder-only')) && (await verifyMail())) {
    await restoreRemovedByEmail(db, returning, 'placeholder-only')
  }

  // why(security): adopt only a bill: placeholder, never a real oid, so a sign-in cannot hijack an identity.
  try {
    const [candidate] = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM teammate
      WHERE lower(email) = lower(${claims.email}) AND NOT provisional AND entra_oid LIKE 'bill:%' LIMIT 1`)
    const adopted = !candidate || !(await verifyMail()) ? [] : await db.execute<{ id: string }>(sql`
      UPDATE teammate
      SET entra_oid = ${claims.oid}, source = 'entra',
          display_name = COALESCE(display_name, ${claims.name ?? null}), last_sync_at = now()
      WHERE id = ${candidate.id}::uuid AND NOT provisional AND entra_oid LIKE 'bill:%'
      RETURNING id::text AS id`)
    if (adopted.length > 0) {
      const adoptedRow = await loadTeammateByOid(db, claims.oid)
      if (adoptedRow) {
        const { signedIn: adoptedSignedIn, ...reloaded } = adoptedRow
        if (!adoptedSignedIn) await markSignedInBestEffort(db, reloaded.teammateId)
        await recordAuditEvent(db, {
          eventType: 'teammate-bill-adopted',
          actorTeammateId: reloaded.teammateId,
          actorSystem: 'oidc-callback',
          subjectKind: 'teammate',
          subjectId: reloaded.teammateId,
          payload: { oid: claims.oid, email: claims.email },
        })
        return { ...reloaded, created: false }
      }
    }
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    const racedRow = await loadTeammateByOid(db, claims.oid)
    if (racedRow) {
      const { signedIn: racedSignedIn, ...raced } = racedRow
      if (!racedSignedIn) await markSignedInBestEffort(db, raced.teammateId)
      return { ...raced, created: false }
    }
  }

  const placement = await resolveJitPlacement(db, claims.oid, placementOpts)

  const bootstrapEmail = getBootstrapAdminEmail()
  const resolvedRole: Role =
    bootstrapEmail && claims.email.toLowerCase() === bootstrapEmail && (await verifyMail())
      ? 'platform-admin'
      : 'developer'

  let inserted: { id: string }[]
  let home = placement
  try {
    inserted = await db.transaction(async (tx) => {
      home = await pinJitHome(tx, placement)
      return tx
        .insert(schema.teammate)
        .values({
          entraOid: claims.oid,
          email: claims.email,
          displayName: claims.name ?? claims.email,
          role: resolvedRole,
          regionId: home.regionId,
          orgUnitId: home.orgUnitId,
          metadata: sql`(${JSON.stringify(home.provenance)}::jsonb || jsonb_build_object('placedAt', now()))`,
          signedInAt: sql`now()`,
        })
        .onConflictDoNothing({ target: schema.teammate.entraOid })
        .returning({ id: schema.teammate.id })
    })
  } catch (err) {
    if (isUniqueViolation(err)) {
      const [collider] = await db
        .select({ id: schema.teammate.id })
        .from(schema.teammate)
        .where(
          sql`lower(${schema.teammate.email}) = lower(${claims.email})
              AND NOT ${schema.teammate.provisional}
              AND ${schema.teammate.entraOid} NOT LIKE 'bill:%'`,
        )
        .limit(1)
      await recordAuditEvent(db, {
        eventType: 'teammate-bind-collision',
        actorSystem: 'oidc-callback',
        subjectKind: 'teammate',
        subjectId: collider?.id ?? null,
        payload: { email: claims.email, oid: claims.oid },
      })
      throw new Error(
        `JIT teammate bind failed: email ${claims.email} is already owned by another identity (oid ${claims.oid} differs). Resolve the duplicate teammate before this user can sign in.`,
        { cause: err },
      )
    }
    throw err
  }

  const createdRow = await loadTeammateByOid(db, claims.oid)
  if (!createdRow) {
    throw new Error(
      `JIT teammate creation failed: insert succeeded but row not visible for oid=${claims.oid}.`,
    )
  }
  const { signedIn: createdSignedIn, ...reloaded } = createdRow
  if (!createdSignedIn) await markSignedInBestEffort(db, reloaded.teammateId)

  if (inserted.length > 0) {
    await recordAuditEvent(db, {
      eventType: 'teammate-jit-created',
      actorTeammateId: reloaded.teammateId,
      actorSystem: 'oidc-callback',
      subjectKind: 'teammate',
      subjectId: reloaded.teammateId,
      payload: {
        oid: claims.oid,
        email: claims.email,
        name: claims.name ?? null,
        role: reloaded.role,
        bootstrapMatch: resolvedRole === 'platform-admin',
        placement: { ...home.outcome, regionId: home.regionId, orgUnitId: home.orgUnitId },
      },
    })
  }

  return { ...reloaded, created: inserted.length > 0 }
}

async function loadTeammateByOid(
  db: PostgresJsDatabase<typeof schema>,
  oid: string,
  returning?: { email: string; displayName: string | null },
): Promise<(Omit<ResolvedTeammate, 'created'> & { signedIn: boolean }) | null> {
  const found = await selectTeammateByOid(db, oid)
  if (found?.personalRemovedAt && returning) {
    await restoreOrRefuse(db, found.id, { ...returning, oid })
    return buildLoaded(await selectTeammateByOid(db, oid))
  }
  return buildLoaded(found)
}

async function selectTeammateByOid(db: PostgresJsDatabase<typeof schema>, oid: string) {
  const [row] = await db
    .select({
      id: schema.teammate.id,
      email: schema.teammate.email,
      displayName: schema.teammate.displayName,
      role: schema.teammate.role,
      regionId: schema.teammate.regionId,
      orgUnitId: schema.teammate.orgUnitId,
      revokedAt: schema.teammate.revokedAt,
      isActive: schema.teammate.isActive,
      signedInAt: schema.teammate.signedInAt,
      personalRemovedAt: schema.teammate.personalRemovedAt,
      orgPath: schema.orgUnit.path,
    })
    .from(schema.teammate)
    .leftJoin(schema.orgUnit, eq(schema.orgUnit.id, schema.teammate.orgUnitId))
    .where(eq(schema.teammate.entraOid, oid))
    .limit(1)
  return row ?? null
}

function buildLoaded(
  row: Awaited<ReturnType<typeof selectTeammateByOid>>,
): (Omit<ResolvedTeammate, 'created'> & { signedIn: boolean }) | null {
  if (!row) return null

  if (row.orgPath == null) {
    throw new Error(
      `Teammate ${row.id} references missing org_unit ${row.orgUnitId} — investigate before continuing.`,
    )
  }

  const role: Role = isRole(row.role) ? row.role : 'developer'

  return {
    teammateId: row.id,
    email: row.email,
    displayName: row.displayName ?? row.email,
    role,
    regionId: row.regionId,
    orgPath: row.orgPath,
    revokedAt: row.revokedAt,
    isActive: row.isActive,
    signedIn: row.signedInAt != null,
  }
}
