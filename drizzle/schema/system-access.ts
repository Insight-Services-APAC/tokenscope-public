import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, integer, timestamp, primaryKey, index, uniqueIndex } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const systemClient = pgTable(
  'system_client',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    name: text('name').notNull(),
    description: text('description'),
    tokenHash: text('token_hash').notNull(),
    tokenHint: text('token_hint').notNull(),
    scopeKind: text('scope_kind').notNull(),
    regionIds: uuid('region_ids').array().notNull().default(sql`'{}'`),
    projectIds: uuid('project_ids').array().notNull().default(sql`'{}'`),
    rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(60),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => teammate.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => teammate.id),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('system_client_token_hash_unique').on(t.tokenHash),
    index('system_client_created_idx').on(t.createdAt.desc()),
  ],
)

export const systemClientRate = pgTable(
  'system_client_rate',
  {
    clientId: uuid('client_id')
      .notNull()
      .references(() => systemClient.id, { onDelete: 'cascade' }),
    minute: timestamp('minute', { withTimezone: true }).notNull(),
    calls: integer('calls').notNull(),
  },
  (t) => [primaryKey({ columns: [t.clientId, t.minute] })],
)
