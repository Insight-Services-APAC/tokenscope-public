import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { AgentPartMappingRow, AgentPart } from '../../shared/agent-cost/types'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

// why(invariant): the region's own entry sorts first, so partOfKind finds it before the global one with the same label.
export async function loadPartMapping(exec: Exec, regionId: string): Promise<AgentPartMappingRow[]> {
  const rows = await exec.execute<{ label: string; part: AgentPart | null }>(sql`
    SELECT label, part FROM activity_type
     WHERE is_active = TRUE
       AND (region_id IS NULL OR region_id = ${regionId}::uuid)
     ORDER BY (region_id IS NULL), sort_order, lower(label)
  `)
  return [...rows]
}
