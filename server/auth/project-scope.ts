import { createError, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { requireAuth, requireRegionScope } from './rbac'
import { placedBelowRegionRootPredicate } from './org-subtree-scope'
import { isPlatformAdmin } from '../../shared/auth/roles'

export interface ProjectScope {
  regionId: string
  couPath: string
}

function isWithin(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(ancestor + '.')
}

// why(security): a missing region on either side refuses, so undefined === undefined cannot grant every region.
function sameRegion(a: string | null | undefined, b: string | null | undefined): boolean {
  return typeof a === 'string' && a !== '' && a === b
}

export async function assertProjectScope(
  event: H3Event,
  project: ProjectScope,
  tx: PostgresJsDatabase<typeof schema>,
): Promise<void> {
  const session = await requireAuth(event)
  if (session.role === 'admin') {
    await requireRegionScope(event, project.regionId)
    return
  }
  if (session.role === 'manager') {
    // why(rls): the region clamp wraps the subtree test; the ltree test alone passes a colliding path from another region.
    const scopeDenied = () =>
      createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/project-scope',
          title: 'Project outside org scope',
          status: 403,
          detail: 'This project is not within your region and org subtree.',
        },
      })
    if (
      !sameRegion(session.regionId, project.regionId) ||
      !isWithin(project.couPath, session.orgPath)
    ) {
      throw scopeDenied()
    }
    const [home] = await tx.execute<{ ok: boolean }>(sql`SELECT ${placedBelowRegionRootPredicate()} AS ok`)
    if (home?.ok !== true) throw scopeDenied()
    return
  }
  if (isPlatformAdmin(session.role)) {
    return
  }
  // why(rbac): default deny; a role not listed gets no project-write scope.
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/project-scope',
      title: 'Forbidden',
      status: 403,
      detail: `Role '${session.role}' is not permitted to act on this project.`,
    },
  })
}
