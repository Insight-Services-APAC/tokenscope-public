import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, numeric, timestamp } from 'drizzle-orm/pg-core'
import { region, teammate } from './identity'

export const governanceSetting = pgTable('governance_setting', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  key: text('key').notNull(),
  scopeType: text('scope_type').notNull(),
  scopeId: uuid('scope_id').references(() => region.id),
  valueNumeric: numeric('value_numeric').notNull(),
  updatedBy: uuid('updated_by').references(() => teammate.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
