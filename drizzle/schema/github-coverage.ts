import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, integer, boolean, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'
import { providerEnterprise, providerOrg } from './governance'

export const providerOrgCoverage = pgTable(
  'provider_org_coverage',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    providerEnterpriseId: uuid('provider_enterprise_id')
      .notNull()
      .references(() => providerEnterprise.id),
    orgLogin: text('org_login').notNull(),
    state: text('state').notNull(),
    providerOrgId: uuid('provider_org_id').references(() => providerOrg.id),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex('provider_org_coverage_enterprise_login_unique').on(t.providerEnterpriseId, t.orgLogin)],
)

export const providerEnterpriseCoverageCensus = pgTable('provider_enterprise_coverage_census', {
  providerEnterpriseId: uuid('provider_enterprise_id')
    .primaryKey()
    .references(() => providerEnterprise.id),
  available: boolean('available').notNull(),
  capped: boolean('capped').notNull().default(false),
  unavailableReason: text('unavailable_reason'),
  orgCount: integer('org_count'),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})
