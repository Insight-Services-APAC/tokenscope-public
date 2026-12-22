import { sql } from 'drizzle-orm'
import { pgTable, uuid, date, numeric, timestamp, jsonb } from 'drizzle-orm/pg-core'
import { orgUnit } from './identity'
import { providerEnterprise, providerOrg } from './governance'

export const copilotPoolBill = pgTable('copilot_pool_bill', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  month: date('month').notNull(),
  providerEnterpriseId: uuid('provider_enterprise_id')
    .notNull()
    .references(() => providerEnterprise.id),
  providerOrgId: uuid('provider_org_id').references(() => providerOrg.id),
  costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
  // why(provider): GitHub can report a seat held for part of a month as a fraction, so the quantity is kept as reported
  seats: numeric('seats'),
  licenseNetUsd: numeric('license_net_usd', { precision: 14, scale: 6 }),
  includedAllowanceUsd: numeric('included_allowance_usd', { precision: 14, scale: 6 }),
  usageGrossUsd: numeric('usage_gross_usd', { precision: 14, scale: 6 }),
  overageNetUsd: numeric('overage_net_usd', { precision: 14, scale: 6 }),
  unclassifiedNetUsd: numeric('unclassified_net_usd', { precision: 14, scale: 6 })
    .notNull()
    .default('0'),
  pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull().defaultNow(),
  rawPayload: jsonb('raw_payload'),
})
