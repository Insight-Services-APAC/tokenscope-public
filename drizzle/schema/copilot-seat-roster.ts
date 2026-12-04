import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { providerEnterprise } from './governance'

export const copilotSeatRoster = pgTable(
  'copilot_seat_roster',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    providerEnterpriseId: uuid('provider_enterprise_id')
      .notNull()
      .references(() => providerEnterprise.id, { onDelete: 'cascade' }),
    githubLogin: text('github_login').notNull(),
    licenseOrg: text('license_org'),
    teammateId: uuid('teammate_id').references(() => teammate.id),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }),
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('copilot_seat_roster_login_unique').on(t.providerEnterpriseId, sql`lower(${t.githubLogin})`),
    index('copilot_seat_roster_teammate_idx')
      .on(t.teammateId)
      .where(sql`${t.teammateId} IS NOT NULL`),
  ],
)
