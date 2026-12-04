import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, integer, timestamp, index, jsonb } from 'drizzle-orm/pg-core'

export const workerRun = pgTable(
  'worker_run',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    workerName: text('worker_name').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    status: text('status').notNull(),
    durationMs: integer('duration_ms'),
    rowsAffected: integer('rows_affected'),
    // why(security): stored as the error message, truncated; callers must keep secrets out of thrown errors.
    error: text('error'),
    regionId: uuid('region_id'),
    result: jsonb('result'),
  },
  (t) => [
    index('worker_run_name_started_idx').on(t.workerName, t.startedAt.desc()),
    index('worker_run_started_at_idx').on(t.startedAt),
    index('worker_run_running_started_idx').on(t.startedAt).where(sql`status = 'running'`),
  ],
)
