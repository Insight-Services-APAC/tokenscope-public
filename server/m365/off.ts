import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { clearCondition } from '../alerts/engine'
import { ALERT_KINDS, type ConditionKindName } from '../alerts/kinds'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const M365_WORKERS = ['m365-credits-pull', 'm365-seats-read', 'm365-people-pull'] as const

const M365_KINDS = ALERT_KINDS.filter((k) => 'preview' in k && k.preview === 'm365-copilot' && k.type === 'condition').map(
  (k) => k.kind as ConditionKindName,
)

export async function closeM365Conditions(db: Db): Promise<void> {
  for (const kind of M365_KINDS) {
    const open = [
      ...(await db.execute<{ subject_key: string }>(sql`
        SELECT subject_key FROM alert_condition WHERE kind = ${kind} AND cleared_at IS NULL`)),
    ]
    for (const r of open) await clearCondition(db, kind, r.subject_key)
  }
  for (const w of M365_WORKERS) await clearCondition(db, 'ops-alert', `ops:worker:${w}`)
}
