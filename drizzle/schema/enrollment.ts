import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp } from 'drizzle-orm/pg-core'

export const enrollmentSecret = pgTable('enrollment_secret', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  secretHash: text('secret_hash').notNull().unique(),
  label: text('label'),
  notBefore: timestamp('not_before', { withTimezone: true }),
  notAfter: timestamp('not_after', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
