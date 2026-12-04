import { boolean, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const mailSettings = pgTable('mail_settings', {
  id: boolean('id').primaryKey().default(true),
  route: text('route').notNull(),
  acsEndpoint: text('acs_endpoint').notNull().default(''),
  smtpHost: text('smtp_host').notNull().default(''),
  smtpPort: integer('smtp_port').notNull().default(587),
  smtpUsername: text('smtp_username').notNull().default(''),
  fromAddress: text('from_address').notNull().default(''),
  fromName: text('from_name').notNull().default(''),
  dailyLimit: integer('daily_limit'),
  summaryHourUtc: integer('summary_hour_utc').notNull().default(21),
  weeklyDay: integer('weekly_day').notNull().default(0),
  updatedBy: uuid('updated_by').references(() => teammate.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
