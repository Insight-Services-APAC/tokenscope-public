import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp, date, uniqueIndex } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const insightTrial = pgTable(
  'insight_trial',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id, { onDelete: 'cascade' }),
    findingId: text('finding_id').notNull(),
    startedOn: date('started_on').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('insight_trial_teammate_id_finding_id_key').on(t.teammateId, t.findingId)],
)
