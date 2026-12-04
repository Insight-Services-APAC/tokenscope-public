import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { ACTIVITY_LABEL_MAX, cleanDisplayText } from '../../shared/schemas/display-text'

type Exec = Pick<PostgresJsDatabase<Record<string, unknown>>, 'execute'>

export function activityDisplayLabel(s: string): string {
  return s === s.toLowerCase() ? s.replace(/\b\w/g, (c) => c.toUpperCase()) : s
}

export type ActivityVocabulary = ReadonlyMap<string, string>

export async function loadActivityVocabulary(exec: Exec, regionId: string): Promise<ActivityVocabulary> {
  const rows = await exec.execute<{ label: string }>(sql`
    SELECT label FROM activity_type
     WHERE is_active = TRUE
       AND (region_id IS NULL OR region_id = ${regionId}::uuid)
     ORDER BY (region_id IS NULL) DESC, sort_order, lower(label)
  `)
  const out = new Map<string, string>()
  for (const r of rows) {
    const label = cleanDisplayText(activityDisplayLabel(r.label), ACTIVITY_LABEL_MAX)
    if (!label) continue
    const key = label.toLowerCase()
    if (!out.has(key)) out.set(key, label)
  }
  return out
}

export function matchActivityVocabulary(vocab: ActivityVocabulary, emitted: string | undefined): string | null {
  if (!emitted) return null
  return vocab.get(emitted.trim().toLowerCase()) ?? null
}
