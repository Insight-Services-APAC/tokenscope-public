import { sql, type SQL } from 'drizzle-orm'

export function assignedOnlySql(teammateId: string, project: SQL): SQL {
  return sql`(
    NOT EXISTS (
      SELECT 1 FROM project_assignment ao_pa
       WHERE ao_pa.project_id = ${project}
         AND ao_pa.teammate_id = ${teammateId}::uuid)
    AND EXISTS (
      SELECT 1
        FROM usage_assignment_share ao_s
        JOIN usage_assignment_member ao_m
          ON ao_m.assignment_id = ao_s.assignment_id
         AND ao_m.teammate_id = ${teammateId}::uuid
       WHERE ao_s.project_id = ${project}))`
}
