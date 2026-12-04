import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  bigint,
  numeric,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core'
import { region, orgUnit, teammate } from './identity'
import { instanceAttestation } from './instance-attestation'

export const sessionQuarantine = pgTable(
  'session_quarantine',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    conversationId: text('conversation_id').notNull(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => instanceAttestation.instanceId),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    regionId: uuid('region_id')
      .notNull()
      .references(() => region.id),
    orgUnitId: uuid('org_unit_id')
      .notNull()
      .references(() => orgUnit.id),
    sessionTsStart: timestamp('session_ts_start', { withTimezone: true }).notNull(),
    sessionTsEnd: timestamp('session_ts_end', { withTimezone: true }).notNull(),
    instanceTsStart: timestamp('instance_ts_start', { withTimezone: true }).notNull(),
    lastBearerAt: timestamp('last_bearer_at', { withTimezone: true }),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull().default('0'),
    tokens: bigint('tokens', { mode: 'bigint' }).notNull().default(sql`0`),
    reason: text('reason').notNull().default('no-covering-heartbeat'),
    detectedAt: timestamp('detected_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('session_quarantine_conv_instance_unique').on(t.conversationId, t.instanceId),
    index('session_quarantine_teammate_open_idx').on(t.teammateId),
  ],
)
