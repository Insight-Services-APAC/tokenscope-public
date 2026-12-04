import { pgTable, uuid, text, timestamp, primaryKey, index } from 'drizzle-orm/pg-core'
import { instanceAttestation } from './instance-attestation'

export const sessionInstanceReport = pgTable(
  'session_instance_report',
  {
    claudeSessionId: text('claude_session_id').notNull(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => instanceAttestation.instanceId),
    reportedAt: timestamp('reported_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.claudeSessionId, t.instanceId] }),
    index('session_instance_report_instance_t').on(t.instanceId, t.reportedAt),
  ],
)
