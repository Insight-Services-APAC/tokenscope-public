import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, numeric, timestamp } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const personalSubscriptionDeclaration = pgTable('personal_subscription_declaration', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  tool: text('tool').notNull(),
  subscriptionType: text('subscription_type').notNull(),
  monthlyCostUsd: numeric('monthly_cost_usd', { precision: 10, scale: 2 }).notNull(),
  declaredAt: timestamp('declared_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
})
