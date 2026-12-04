import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, integer, timestamp, index } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const telemetryRecoveryRequest = pgTable(
  'telemetry_recovery_request',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    instanceIds: uuid('instance_ids').array().notNull(),
    lookbackDays: integer('lookback_days').notNull(),
    cursorIndex: integer('cursor_index').notNull().default(0),
    cursorDay: integer('cursor_day').notNull().default(0),
    kind: text('kind').notNull().default('operator'),

    status: text('status').notNull().default('pending'),
    reason: text('reason'),
    requestedBy: uuid('requested_by').references(() => teammate.id),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    instancesProcessed: integer('instances_processed').notNull().default(0),
    rowsWritten: integer('rows_written').notNull().default(0),
    errors: integer('errors').notNull().default(0),
    error: text('error'),
    runId: uuid('run_id'),
  },
  (t) => [index('telemetry_recovery_request_claim_idx').on(t.status, t.requestedAt)],
)
