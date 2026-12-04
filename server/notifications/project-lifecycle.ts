import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { reportCondition, notify } from '../alerts'

type Db = PostgresJsDatabase<typeof schema>

async function projectLabel(db: Db, projectId: string): Promise<{ code: string; name: string } | null> {
  const rows = await db.execute<{ code: string; display_name: string }>(sql`
    SELECT code, display_name FROM project WHERE id = ${projectId}::uuid LIMIT 1
  `)
  const p = [...rows][0]
  return p ? { code: p.code, name: p.display_name } : null
}

export async function reportProjectEndingSoon(
  db: Db,
  opts: {
    projectId: string
    regionId: string | null
    endDate: string
    daysRemaining: number
    label?: { code: string; name: string }
  },
): Promise<number> {
  const p = opts.label ?? (await projectLabel(db, opts.projectId))
  const name = p?.name ?? 'A project you work on'
  const r = await reportCondition(
    db,
    'project-ending-soon',
    { key: `project:${opts.projectId}`, projectId: opts.projectId, regionId: opts.regionId },
    {
      line: `${name} ends in ${opts.daysRemaining} day${opts.daysRemaining === 1 ? '' : 's'}. Move your sessions to another project soon.`,
      project: p?.code,
      projectId: opts.projectId,
      endDate: opts.endDate,
      daysRemaining: opts.daysRemaining,
      relatedEntityKind: 'project',
      relatedEntityId: opts.projectId,
    },
  )
  return r.delivered
}

export async function notifyProjectEndedRetag(db: Db, opts: { teammateId: string; projectId: string }): Promise<boolean> {
  const p = await projectLabel(db, opts.projectId)
  const name = p?.name ?? 'A project'
  const r = await notify(db, 'project-ended-retag', opts.teammateId, `project:${opts.projectId}`, {
    line: `${name} has ended. Move your recent spend to another project.`,
    project: p?.code,
    projectId: opts.projectId,
    reason: 'ended-spill',
    relatedEntityKind: 'project',
    relatedEntityId: opts.projectId,
  })
  return r.created
}
