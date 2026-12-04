import { sql } from 'drizzle-orm'
import { pgTable, uuid, numeric, text, timestamp, customType } from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { providerEnterprise } from './governance'

const tstzrange = customType<{ data: string }>({
  dataType() {
    return 'tstzrange'
  },
})

export const copilotRatePlan = pgTable('copilot_rate_plan', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  providerEnterpriseId: uuid('provider_enterprise_id')
    .notNull()
    .references(() => providerEnterprise.id),
  effective: tstzrange('effective').notNull(),
  flatSeatPriceUsd: numeric('flat_seat_price_usd', { precision: 14, scale: 6 }),
  includedAllowanceUsd: numeric('included_allowance_usd', { precision: 14, scale: 6 }),
  notes: text('notes'),
  createdBy: uuid('created_by').references(() => teammate.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
})
