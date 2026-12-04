import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { PlacementCounts } from '../../shared/preview-feature-copy'

type Db = PostgresJsDatabase<Record<string, unknown>>

export async function placementCounts(db: Db): Promise<PlacementCounts> {
  const rows = await db.execute<{ assignments: number; defaults: number; people: number }>(sql`
    SELECT (SELECT COUNT(*) FROM usage_assignment a WHERE a.status = 'active')::int AS assignments,
           (SELECT COUNT(DISTINCT d.teammate_id) FROM person_default_project d)::int AS defaults,
           (SELECT COUNT(*) FROM (
              SELECT m.teammate_id
                FROM usage_assignment_member m
                JOIN usage_assignment a ON a.id = m.assignment_id AND a.status = 'active'
               WHERE NOT EXISTS (SELECT 1 FROM usage_assignment_leave l
                                  WHERE l.assignment_id = a.id AND l.teammate_id = m.teammate_id)
              UNION
              SELECT d.teammate_id FROM person_default_project d
            ) x)::int AS people
  `)
  const r = [...rows][0]
  return {
    assignments: Number(r?.assignments ?? 0),
    defaults: Number(r?.defaults ?? 0),
    people: Number(r?.people ?? 0),
  }
}

export interface SwitchEffect extends PlacementCounts {
  people_changed: number
}

export async function applyAssignmentSwitch(db: Db, on: boolean): Promise<SwitchEffect> {
  const counts = await placementCounts(db)
  const rows = await db.execute<{ n: number }>(
    sql`SELECT usage_switch_resolve(${on ? 'preview switched on' : 'preview switched off'})::int AS n`,
  )
  return { ...counts, people_changed: Number([...rows][0]?.n ?? 0) }
}
