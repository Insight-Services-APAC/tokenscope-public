import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp, index, primaryKey } from 'drizzle-orm/pg-core'

export const kvStore = pgTable(
  'kv_store',
  {
    mount: text('mount').notNull(),
    key: text('key').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'kv_store_pkey', columns: [t.mount, t.key] }),
    index('kv_store_expires_idx')
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
  ],
)
