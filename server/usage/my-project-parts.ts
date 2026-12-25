import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { MyProjectPart } from '../../shared/schemas/my-month'
import type { UsageBucket } from '../utils/me-queries'

type Tx = PostgresJsDatabase<Record<string, unknown>>

// why(invariant): a role is a current membership's only; a project with use and none is still named, as 'none', so no money of the month goes unnamed; the amounts are the month's own buckets.
export async function myProjectParts(tx: Tx, teammateId: string, nowIso: string, buckets: readonly UsageBucket[]): Promise<MyProjectPart[]> {
  if (buckets.length === 0) return []
  const rows = await tx.execute<{ code: string; role: string }>(sql`
    SELECT p.code, pa.role
      FROM project_assignment pa
      JOIN project p ON p.id = pa.project_id
     WHERE pa.teammate_id = ${teammateId}::uuid AND pa.effective @> ${nowIso}::timestamptz`)
  const roles = new Map<string, 'manager' | 'member'>()
  for (const r of rows) {
    if (roles.get(r.code) !== 'manager') roles.set(r.code, r.role === 'manager' ? 'manager' : 'member')
  }
  return buckets
    .filter((b) => roles.has(b.project_code) || Number(b.cost_usd) > 0 || b.at_least_usd !== undefined)
    .map((b): MyProjectPart => {
      const role = roles.get(b.project_code) ?? 'none'
      const hasPart = role !== 'none' && (b.budget_share === 'set' || b.budget_share === 'sole' || b.budget_share === 'even')
      return {
        code: b.project_code,
        name: b.display_name,
        role,
        used_usd: b.at_least_usd ?? b.cost_usd,
        at_least: b.at_least_usd !== undefined,
        part_usd: hasPart ? b.allocation_total_usd : null,
        equal_split: hasPart && b.budget_share === 'even',
      }
    })
    .sort((a, b) => Number(b.used_usd) - Number(a.used_usd) || a.code.localeCompare(b.code))
}
