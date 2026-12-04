import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { clearCondition, clearUnseen, withdrawNotices } from '../alerts/engine'
import { ALERT_KINDS, type ConditionKindName, type NoticeKindName } from '../alerts/kinds'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const ASSIGNMENT_WORKERS = ['usage-assignments'] as const

const OURS = ALERT_KINDS.filter((k) => 'preview' in k && k.preview === 'ai-budget')

export const ASSIGNMENT_INBOX_CONDITIONS = OURS.filter((k) => k.type === 'condition' && k.output === 'inbox').map(
  (k) => k.kind as ConditionKindName,
)
export const ASSIGNMENT_NOTICES = OURS.filter((k) => k.type === 'notice').map((k) => k.kind as NoticeKindName)

const EVERY_OPEN_ONE = new Date('9999-01-01T00:00:00Z')

export async function closeAssignmentAlerts(db: Db): Promise<void> {
  for (const kind of ASSIGNMENT_INBOX_CONDITIONS) await clearUnseen(db, kind, EVERY_OPEN_ONE)
  for (const kind of ASSIGNMENT_NOTICES) await withdrawNotices(db, kind)
  for (const w of ASSIGNMENT_WORKERS) await clearCondition(db, 'ops-alert', `ops:worker:${w}`)
}
