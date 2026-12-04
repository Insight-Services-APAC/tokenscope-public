import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { loadLifecyclePolicyResolver } from '../db/project-lifecycle-policy'
import { reportProjectEndingSoon } from '../notifications/project-lifecycle'
import { clearUnseen, startRun } from '../alerts'

export interface EndingSoonResult {
  projectsInWindow: number
  warningsDispatched: number
  cleared: number
}

interface ProjectRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  region_id: string
  end_date: string
}

const DAY_MS = 86_400_000

export async function runEndingSoon(
  db: PostgresJsDatabase<typeof schema>,
  opts?: { now?: Date },
): Promise<EndingSoonResult> {
  const now = opts?.now ?? new Date()
  const nowMs = now.getTime()
  const runStarted = await startRun(db)
  const policyFor = await loadLifecyclePolicyResolver(db)

  const projects = await db.execute<ProjectRow>(sql`
    SELECT id::text AS id, code, display_name,
           region_id::text AS region_id, end_date::text AS end_date
      FROM project
     WHERE end_date IS NOT NULL AND end_date > ${now.toISOString()}::timestamptz
  `)

  let projectsInWindow = 0
  let warningsDispatched = 0

  for (const p of projects) {
    const warnDays = policyFor(p.region_id).warnDays
    const daysRemaining = Math.max(1, Math.ceil((new Date(p.end_date).getTime() - nowMs) / DAY_MS))
    if (daysRemaining > warnDays) continue
    projectsInWindow += 1

    warningsDispatched += await reportProjectEndingSoon(db, {
      projectId: p.id,
      regionId: p.region_id,
      endDate: p.end_date,
      daysRemaining,
      label: { code: p.code, name: p.display_name },
    })
  }

  const cleared = await clearUnseen(db, 'project-ending-soon', runStarted)

  return { projectsInWindow, warningsDispatched, cleared }
}
