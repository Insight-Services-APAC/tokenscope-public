import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, date, integer, timestamp, index } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const reconciliationBackfillRequest = pgTable(
  'reconciliation_backfill_request',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    provider: text('provider').notNull(),
    targetKind: text('target_kind').notNull(),
    externalRef: text('external_ref').notNull(),
    displayName: text('display_name'),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    cursorDate: date('cursor_date'),

    status: text('status').notNull().default('pending'),
    requestedBy: uuid('requested_by').references(() => teammate.id),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    rowsWritten: integer('rows_written').notNull().default(0),
    error: text('error'),
    runId: uuid('run_id'),
    unasserted: integer('unasserted').notNull().default(0),
    changedMonths: date('changed_months').array().notNull().default(sql`'{}'`),
    incompleteDays: date('incomplete_days').array().notNull().default(sql`'{}'`),
  },
  (t) => [index('reconciliation_backfill_request_claim_idx').on(t.status, t.requestedAt)],
)
