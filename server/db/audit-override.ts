import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from './audit'
import { overrideSentence } from '../../shared/override-warnings'

export interface OverrideInput {
  actorTeammateId: string
  actorName: string
  area: 'split-caps' | 'topup' | 'send-to-person' | 'project-lifecycle'
  choice: string
  warning: string
  subjectKind: string
  subjectId?: string | null
  ipAddress?: string | null
  userAgent?: string | null
}

// why(rls): the row shares the caller's request-RLS transaction, so it commits or rolls back with the choice it records.
export async function recordOverride(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  input: OverrideInput,
): Promise<{ id: string; sentence: string }> {
  const sentence = overrideSentence(input.actorName, input.choice, input.warning)
  const { id } = await recordAuditEvent(tx, {
    eventType: 'human-override',
    actorTeammateId: input.actorTeammateId,
    subjectKind: input.subjectKind,
    subjectId: input.subjectId ?? null,
    payload: { area: input.area, choice: input.choice, warning: input.warning, sentence },
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  })
  return { id, sentence }
}
