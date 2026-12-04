import { createError, setCookie, type H3Event } from 'h3'
import { eq, sql } from 'drizzle-orm'
import { consola } from 'consola'
import { getUserSession } from 'nuxt-oidc-auth/runtime/server/utils/session.js'
import { DEMO_PERSONAS, type Role } from '../../shared/auth/roles'
import { resolveOrCreateTeammate, type OidcClaims } from '../auth/jit-teammate'
import { readPersonaOverrideCookie } from './persona-override-cookie'
import { signInRefusalDetail } from '../auth/sign-in-refusal'
import { currentServerDeployEnv, isDemoCapableEnv } from '../../shared/env/deploy-env'
import { getDb, schema } from '../db'

export function isPersonaOverrideAllowed(): boolean {
  return (process.env.NUXT_ALLOW_PERSONA_OVERRIDE ?? '').toLowerCase() === 'true'
}

export interface Session {
  teammateId: string
  email: string
  displayName: string
  role: Role
  regionId: string
  orgPath: string
  impersonatorOid?: string
  impersonatorEmail?: string
  impersonatedAt?: string
  issuedAt: string
}

interface OidcUserSessionLike {
  loggedInAt?: number | string
  userName?: string
  claims?: Record<string, unknown>
  userInfo?: Record<string, unknown>
}

const SESSION_CTX_KEY = '__tokenscope_session'
const NEGATIVE_CTX_KEY = '__tokenscope_session_negative'

export async function tryAuth(event: H3Event): Promise<Session | null> {
  if (!event.context) {
    event.context = {} as H3Event['context']
  }
  const cached = event.context[SESSION_CTX_KEY] as Session | undefined
  if (cached) return cached
  if (event.context[NEGATIVE_CTX_KEY]) return null

  const session = await resolveSession(event)
  if (session) {
    // why(security): the cached session is frozen so a later caller in the request cannot mutate it
    Object.freeze(session)
    event.context[SESSION_CTX_KEY] = session
  } else {
    event.context[NEGATIVE_CTX_KEY] = true
  }
  return session
}

export function presetRequestSession(event: H3Event, session: Session): void {
  if (!event.context) event.context = {} as H3Event['context']
  event.context[SESSION_CTX_KEY] = Object.freeze({ ...session })
  event.context[NEGATIVE_CTX_KEY] = false
}

export async function requireAuth(event: H3Event): Promise<Session> {
  const session = await tryAuth(event)
  if (!session) {
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthenticated',
      data: {
        type: 'https://tokenscope.example.com/errors/unauthenticated',
        title: 'Unauthenticated',
        status: 401,
        detail: 'Sign in to access this resource.',
      },
    })
  }
  return session
}

async function resolveSession(event: H3Event): Promise<Session | null> {
  // why(security): the persona cookie is read only on demo-capable envs, even if the dev-mode or override flags drift true
  const demoCapable = isDemoCapableEnv(currentServerDeployEnv())
  const devMode = demoCapable && process.env.NUXT_OIDC_AUTH_DEV_MODE === 'true'
  const allowOverride = demoCapable && isPersonaOverrideAllowed()

  if (devMode) {
    return resolveFromOverrideOnly(event, allowOverride)
  }

  const oidcSession = await readOidcSession(event)
  if (!oidcSession) return null

  const claims = extractClaims(oidcSession)
  if (!claims) return null

  const db = getDb()
  let session: Session
  let revocationRow: RevocationFields
  try {
    const resolved = await resolveOrCreateTeammate(db, claims)
    revocationRow = { revokedAt: resolved.revokedAt, isActive: resolved.isActive }
    session = {
      teammateId: resolved.teammateId,
      email: resolved.email,
      displayName: resolved.displayName,
      role: resolved.role,
      regionId: resolved.regionId,
      orgPath: resolved.orgPath,
      issuedAt: oidcLoggedInAtIso(oidcSession),
    }
  } catch (err) {
    const refusedDetail = signInRefusalDetail(err)
    if (refusedDetail) {
      setCookie(event, 'auth-jit-error', refusedDetail, {
        httpOnly: false,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: 120,
      })
      consola.info('[auth] sign-in refused at JIT', refusedDetail)
      return null
    }
    consola.warn('[auth] OIDC enrichment failed', err instanceof Error ? err.message : err)
    return null
  }

  if (allowOverride) {
    const overridden = await applyPersonaOverride(event, session, db)
    if (overridden) {
      if (await isRevoked(db, overridden)) return null
      return overridden
    }
  }

  if (revocationDenies(revocationRow, session.issuedAt)) return null

  return session
}

interface PersonaTarget {
  id: string
  email: string
  displayName: string | null
  role: Role
  regionId: string
  orgPath: string
}

async function resolvePersonaTarget(
  db: ReturnType<typeof getDb>,
  targetTeammateId: string,
): Promise<PersonaTarget | null> {
  const [tm] = await db
    .select({
      id: schema.teammate.id,
      email: schema.teammate.email,
      displayName: schema.teammate.displayName,
      role: schema.teammate.role,
      regionId: schema.teammate.regionId,
      orgUnitId: schema.teammate.orgUnitId,
    })
    .from(schema.teammate)
    .where(eq(schema.teammate.id, targetTeammateId))
    .limit(1)
  if (!tm) return null

  // why(security): an override may only target a DEMO_PERSONAS teammate, even if the HMAC secret leaks
  const targetIsDemo = DEMO_PERSONAS.some(
    (p) => p.email.toLowerCase() === tm.email.toLowerCase(),
  )
  if (!targetIsDemo) return null

  const [unit] = await db
    .select({ path: schema.orgUnit.path })
    .from(schema.orgUnit)
    .where(eq(schema.orgUnit.id, tm.orgUnitId))
    .limit(1)
  if (!unit) return null

  return {
    id: tm.id,
    email: tm.email,
    displayName: tm.displayName,
    role: tm.role as Role,
    regionId: tm.regionId,
    orgPath: unit.path,
  }
}

async function resolveFromOverrideOnly(
  event: H3Event,
  allowOverride: boolean,
): Promise<Session | null> {
  if (!allowOverride) {
    return null
  }
  const override = readPersonaOverrideCookie(event)
  if (!override) return null

  const db = getDb()
  const target = await resolvePersonaTarget(db, override.targetTeammateId)
  if (!target) return null

  const session: Session = {
    teammateId: target.id,
    email: target.email,
    displayName: target.displayName ?? target.email,
    role: target.role,
    regionId: target.regionId,
    orgPath: target.orgPath,
    issuedAt: override.issuedAt,
    ...(override.impersonatorOid ? { impersonatorOid: override.impersonatorOid } : {}),
    ...(override.impersonatorEmail ? { impersonatorEmail: override.impersonatorEmail } : {}),
    ...(override.impersonatorOid ? { impersonatedAt: override.issuedAt } : {}),
  }

  if (await isRevoked(db, session)) return null
  return session
}

async function applyPersonaOverride(
  event: H3Event,
  baseSession: Session,
  db: ReturnType<typeof getDb>,
): Promise<Session | null> {
  const override = readPersonaOverrideCookie(event)
  if (!override) return null

  // why(security): an override is honoured only when its impersonator OID matches the live OIDC identity
  if (!override.impersonatorOid) return null
  const [callerOid] = await db
    .select({ entraOid: schema.teammate.entraOid })
    .from(schema.teammate)
    .where(eq(schema.teammate.id, baseSession.teammateId))
    .limit(1)
  if (!callerOid || callerOid.entraOid !== override.impersonatorOid) return null

  const target = await resolvePersonaTarget(db, override.targetTeammateId)
  if (!target) return null

  return {
    teammateId: target.id,
    email: target.email,
    displayName: target.displayName ?? target.email,
    role: target.role,
    regionId: target.regionId,
    orgPath: target.orgPath,
    impersonatorOid: override.impersonatorOid,
    impersonatorEmail: override.impersonatorEmail,
    impersonatedAt: override.issuedAt,
    issuedAt: override.issuedAt,
  }
}

async function readOidcSession(event: H3Event): Promise<OidcUserSessionLike | null> {
  try {
    const raw = (await getUserSession(event)) as OidcUserSessionLike | null
    if (!raw || typeof raw !== 'object') return null
    if (Object.keys(raw).length === 0) return null
    return raw
  } catch {
    return null
  }
}

function extractClaims(oidcSession: OidcUserSessionLike): OidcClaims | null {
  const claims = oidcSession.claims ?? {}
  const userInfo = oidcSession.userInfo ?? {}
  const oid = (claims as Record<string, unknown>).oid as string | undefined
  const email =
    ((claims as Record<string, unknown>).email as string | undefined) ??
    oidcSession.userName ??
    ((userInfo as Record<string, unknown>).email as string | undefined)
  const name =
    ((claims as Record<string, unknown>).name as string | undefined) ??
    ((userInfo as Record<string, unknown>).name as string | undefined)
  const upnRaw =
    ((claims as Record<string, unknown>).preferred_username as string | undefined) ??
    ((claims as Record<string, unknown>).upn as string | undefined) ??
    ((userInfo as Record<string, unknown>).preferred_username as string | undefined)
  const upn = upnRaw?.toLowerCase()
  if (!oid || !email) return null
  return { oid, email, name, upn }
}

// why(security): an unknown mint time falls back to epoch so the session sorts before every revocation
function oidcLoggedInAtIso(oidcSession: OidcUserSessionLike): string {
  const v = oidcSession.loggedInAt
  if (typeof v === 'number') return new Date(v * 1000).toISOString()
  if (typeof v === 'string') return v
  return new Date(0).toISOString()
}

interface RevocationRow extends Record<string, unknown> {
  revoked_at: string | Date | null
  is_active: boolean | null
}

function parseRevokedAtMs(value: string | Date | null | undefined): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

interface RevocationFields {
  revokedAt: string | Date | null
  isActive: boolean | null
}

export function revocationDenies(
  row: RevocationFields | null | undefined,
  issuedAt: string,
): boolean {
  if (!row) return true
  if (row.isActive !== true) return true
  const revokedMs = parseRevokedAtMs(row.revokedAt)
  const issuedAtMs = Date.parse(issuedAt) || 0
  return revokedMs !== null && revokedMs > issuedAtMs
}

async function isRevoked(
  db: ReturnType<typeof getDb>,
  session: Session,
): Promise<boolean> {
  const issuedAtMs = Date.parse(session.issuedAt) || 0

  const rows = await db.execute<RevocationRow>(sql`
    SELECT revoked_at, is_active FROM teammate WHERE id = ${session.teammateId}::uuid LIMIT 1
  `)
  const row = [...rows][0]
  if (!row) return true
  if (row.is_active !== true) return true
  const primaryRevokedMs = parseRevokedAtMs(row.revoked_at)
  if (primaryRevokedMs !== null && primaryRevokedMs > issuedAtMs) return true

  if (session.impersonatorOid) {
    const impRows = await db.execute<RevocationRow>(sql`
      SELECT revoked_at, is_active FROM teammate WHERE entra_oid = ${session.impersonatorOid} LIMIT 1
    `)
    const impRow = [...impRows][0]
    if (impRow && impRow.is_active !== true) return true
    const impRevokedMs = parseRevokedAtMs(impRow?.revoked_at ?? null)
    if (impRevokedMs !== null && impRevokedMs > issuedAtMs) return true
  }

  return false
}

