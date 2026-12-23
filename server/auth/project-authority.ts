import { createError, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { requireAuth } from './rbac'
import { assertProjectScope, type ProjectScope } from './project-scope'
import { isProjectManager } from './org-roles'
import { isPlatformAdmin } from '../../shared/auth/roles'
import { requestClock } from '../utils/request-clock'
import type { Session } from '../utils/auth'

type Tx = PostgresJsDatabase<typeof schema>

export interface ProjectTarget extends ProjectScope {
  id: string
}

export async function loadProjectTarget(tx: Tx, projectId: string): Promise<ProjectTarget | null> {
  const rows = await tx.execute<{ id: string; region_id: string; cou_path: string }>(sql`
    SELECT p.id::text AS id, p.region_id::text AS region_id, cou.path::text AS cou_path
    FROM project p
    JOIN org_unit cou ON cou.id = p.cost_owning_unit_id
    WHERE p.id = ${projectId}::uuid
    LIMIT 1
  `)
  const row = [...rows][0]
  return row ? { id: row.id, regionId: row.region_id, couPath: row.cou_path } : null
}

export function isProjectAdmin(session: Pick<Session, 'role' | 'regionId'>, projectRegionId: string): boolean {
  if (isPlatformAdmin(session.role)) return true
  return (
    session.role === 'admin' &&
    typeof session.regionId === 'string' &&
    session.regionId !== '' &&
    session.regionId === projectRegionId
  )
}

function notAuthorised() {
  return createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/project-authority',
      title: 'Not a manager of this project',
      status: 403,
      detail: "Only this project's managers or an admin can do this.",
    },
  })
}

export type ScopeOrManagerVia = 'scope' | 'project-manager'

export async function assertProjectScopeOrManager(
  event: H3Event,
  tx: Tx,
  project: ProjectTarget,
  at: string = requestClock(event).now,
): Promise<ScopeOrManagerVia> {
  try {
    await assertProjectScope(event, project, tx)
    return 'scope'
  } catch (err) {
    if ((err as { statusCode?: number })?.statusCode !== 403) throw err
    const session = await requireAuth(event)
    if (await isProjectManager(tx, session.teammateId, project.id, at)) {
      return 'project-manager'
    }
    throw err
  }
}

export type ManagerOrAdminVia = 'admin' | 'project-manager'

export async function assertProjectManagerOrAdmin(
  event: H3Event,
  tx: Tx,
  project: ProjectTarget,
  at: string = requestClock(event).now,
): Promise<ManagerOrAdminVia> {
  const session = await requireAuth(event)
  if (isProjectAdmin(session, project.regionId)) return 'admin'
  if (await isProjectManager(tx, session.teammateId, project.id, at)) {
    return 'project-manager'
  }
  throw notAuthorised()
}

function onlyAnAdmin(title: string, detail: string) {
  return createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: { type: 'https://tokenscope.example.com/errors/project-authority', title, status: 403, detail },
  })
}

export function pmCannotProvision() {
  return onlyAnAdmin(
    'Only an admin can add this person',
    'As the project manager you can add people who already use TokenScope. Ask an admin to add someone from the directory.',
  )
}

export function pmCannotPromote() {
  return onlyAnAdmin(
    'Only an admin can make this person a manager',
    'They have not signed in to TokenScope yet. Ask an admin, or ask them to sign in once.',
  )
}
