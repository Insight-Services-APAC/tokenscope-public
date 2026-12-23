import { createError, getRouterParam, type H3Event } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../auth/rbac'
import { requireReportScope } from '../auth/report-scope'
import { withRequestRls } from '../db/request-rls'
import { isPlatformAdmin } from '../../shared/auth/roles'
import type { Session } from '../utils/auth'
import { isUuid } from '../utils/uuid'
import { getValidated } from '../utils/validated-body'

// why(rbac): every FinOps route admits Admins and holders of an active finops grant through this one guard, read afresh on each request.
export async function requireFinops(event: H3Event): Promise<Session> {
  const session = await requireAuth(event)
  // why(perf): an Admin opens the area by role alone, so the grant read is skipped.
  if (isPlatformAdmin(session.role)) return session
  return (await withRequestRls(event, (tx) => requireReportScope(event, tx, 'finops'))).session
}

const ScopeQuery = z.object({ region: z.string().uuid().optional() })

export async function finopsRegion(event: H3Event): Promise<string | null> {
  return (await getValidated(event, ScopeQuery)).region ?? null
}

export function finopsIdParam(event: H3Event): string {
  const id = getRouterParam(event, 'id')
  if (!isUuid(id))
    throw createError({
      statusCode: 400,
      statusMessage: 'Bad Request',
      data: { detail: 'The id is not a valid id.' },
    })
  return id
}

export function finopsNotFound(what: string): never {
  throw createError({
    statusCode: 404,
    statusMessage: 'Not Found',
    data: { detail: `That ${what} was not found.` },
  })
}
