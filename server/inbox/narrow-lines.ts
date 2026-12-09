import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { alertKind } from '../alerts/kinds'

type Tx = PostgresJsDatabase<typeof schema>

interface Line {
  facts?: Record<string, unknown>
}

export interface NarrowableItem {
  category: string
  subject: string
  body: unknown
  related_entity_kind: string | null
  related_entity_id: string | null
}

// why(rbac): the item is shared by every project the reader was told about, so the lines they may still read are the ones for projects they manage now; the rest, and their facts, are not returned.
export function narrowBudgetEndingItem<T extends NarrowableItem>(item: T, managedProjectIds: ReadonlySet<string>): T {
  if (item.category !== 'budget-ending' || typeof item.body !== 'object' || item.body === null) return item
  const body = item.body as { lines?: Line[] } & Record<string, unknown>
  if (!Array.isArray(body.lines)) return item
  const lines = body.lines.filter((l) => managedProjectIds.has(String(l.facts?.projectId ?? '')))
  if (lines.length === body.lines.length) return item
  const only = lines.length === 1 ? (lines[0]!.facts ?? {}) : null
  const titleMany = (alertKind('budget-ending') as { titleMany: string }).titleMany
  return {
    ...item,
    body: { ...(only ?? {}), module: true, lines, legacy_lines: [] },
    subject: only ? String(only.line ?? item.subject) : titleMany.replace('{n}', String(lines.length)),
    related_entity_kind: only ? ((only.relatedEntityKind as string | undefined) ?? null) : null,
    related_entity_id: only ? ((only.relatedEntityId as string | undefined) ?? null) : null,
  }
}

// why(rbac): a collapsed item now points at one project the reader manages, so its open-project and budget links are that project's; the list query resolved them for the old, empty link.
export async function projectTargets(tx: Tx, teammateId: string, ids: string[]): Promise<Map<string, { code: string; allocationId: string | null }>> {
  if (ids.length === 0) return new Map()
  const rows = await tx.execute<{ id: string; code: string; allocation_id: string | null }>(sql`
    SELECT p.id::text AS id, p.code,
           (SELECT al.id::text FROM allocation al
             WHERE al.scope_type = 'project' AND al.scope_id = p.id AND al.allocation_kind = 'baseline'
               AND al.teammate_id IS NULL AND al.effective @> CURRENT_TIMESTAMP
             ORDER BY lower(al.effective) DESC LIMIT 1) AS allocation_id
      FROM project p
     WHERE p.id = ANY(${sql.param(ids)}::uuid[])
       AND EXISTS (SELECT 1 FROM project_assignment pa
                    WHERE pa.project_id = p.id AND pa.teammate_id = ${teammateId}::uuid
                      AND pa.role = 'manager' AND pa.effective @> now())`)
  return new Map([...rows].map((r) => [r.id, { code: r.code, allocationId: r.allocation_id }]))
}

export async function managedProjectIds(tx: Tx, teammateId: string): Promise<Set<string>> {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT DISTINCT project_id::text AS id FROM project_assignment
     WHERE teammate_id = ${teammateId}::uuid AND role = 'manager' AND effective @> now()`)
  return new Set([...rows].map((r) => r.id))
}
