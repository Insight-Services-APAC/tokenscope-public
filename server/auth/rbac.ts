// why(rbac): this gate is the authorization boundary; RLS policies do not execute, so nothing sits behind it.
import { createError, type H3Event } from 'h3'
import { consola } from 'consola'
import { requireAuth as utilsRequireAuth, type Session } from '../utils/auth'
import { isRole, isPlatformAdmin, type Role } from '../../shared/auth/roles'

export const requireAuth = utilsRequireAuth

function logDenied(event: H3Event, session: Session, gate: 'role' | 'region', need: string): void {
  consola.warn('[rbac] authz-denied', {
    event: 'authz-denied',
    teammateId: session.teammateId,
    role: session.role,
    regionId: session.regionId,
    path: event.path,
    gate,
    need,
  })
}

export async function requireRole(event: H3Event, ...allowed: Role[]): Promise<Session> {
  const session = await utilsRequireAuth(event)
  if (isPlatformAdmin(session.role)) return session
  if (!isRole(session.role) || !allowed.includes(session.role)) {
    logDenied(event, session, 'role', allowed.join(','))
    throw createError({
      statusCode: 403,
      statusMessage: 'Forbidden',
      data: {
        type: 'https://tokenscope.example.com/errors/forbidden',
        title: 'Forbidden',
        status: 403,
        detail: `Role '${session.role}' is not permitted for this endpoint (need one of: ${allowed.join(', ')}).`,
      },
    })
  }
  return session
}

// why(rbac): explicit role allowlist, fail closed; an unlisted role is denied, never granted unbounded region scope.
// why(security): a region denial must look like not-found, or a region admin can enumerate ids in other regions.
export async function requireRegionScopeOrNotFound(
  event: H3Event,
  regionId: string,
  notFound: unknown,
): Promise<void> {
  try {
    await requireRegionScope(event, regionId)
  } catch (err) {
    if ((err as { statusCode?: number })?.statusCode === 403) throw notFound
    throw err
  }
}

export async function requireRegionScope(event: H3Event, regionId: string): Promise<Session> {
  const session = await utilsRequireAuth(event)
  if (isPlatformAdmin(session.role)) return session
  if (session.role === 'admin') {
    if (session.regionId !== regionId) {
      logDenied(event, session, 'region', regionId)
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/region-scope',
          title: 'Region scope mismatch',
          status: 403,
          detail: 'Region admin scope does not include this region.',
        },
      })
    }
    return session
  }
  logDenied(event, session, 'region', regionId)
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/region-scope',
      title: 'Region scope mismatch',
      status: 403,
      detail: `Role '${session.role}' has no region-scoped access.`,
    },
  })
}

export type { Session }
