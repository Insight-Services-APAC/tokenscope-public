import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const directoryExclusionPattern = pgTable('directory_exclusion_pattern', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  pattern: text('pattern').notNull(),
  note: text('note'),
  createdBy: uuid('created_by').references(() => teammate.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
