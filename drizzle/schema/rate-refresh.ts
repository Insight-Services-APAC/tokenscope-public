import { sql } from 'drizzle-orm'
import { jsonb, numeric, pgTable, smallint, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'

export const rateRefreshStatus = pgTable('rate_refresh_status', {
  id: smallint('id').primaryKey().default(1),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastFailureAt: timestamp('last_failure_at', { withTimezone: true }),
  lastFailureReason: text('last_failure_reason'),
  listPrices: jsonb('list_prices').notNull().default(sql`'[]'::jsonb`),
})

export const rateRefreshHeld = pgTable(
  'rate_refresh_held',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    scopeKey: text('scope_key').notNull(),
    model: text('model').notNull(),
    unit: text('unit').notNull(),
    oldCostUsd: numeric('old_cost_usd', { precision: 14, scale: 8 }),
    proposedCostUsd: numeric('proposed_cost_usd', { precision: 14, scale: 8 }).notNull(),
    reason: text('reason').notNull(),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
  },
  (t) => [unique('rate_refresh_held_line_key').on(t.scopeKey, t.model, t.unit)],
)
