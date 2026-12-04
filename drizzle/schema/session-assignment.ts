import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp, numeric, boolean, uniqueIndex, index } from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { project } from './projects'

export const sessionAssignment = pgTable(
  'session_assignment',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    claudeSessionId: text('claude_session_id').notNull(),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    projectId: uuid('project_id').references(() => project.id),
    activity: text('activity'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    source: text('source').notNull().default('manual'),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    dismissedCostUsd: numeric('dismissed_cost_usd', { precision: 14, scale: 6 }),
    noProject: boolean('no_project').notNull().default(false),
  },
  (t) => [
    uniqueIndex('session_assignment_session_teammate_unique').on(
      t.claudeSessionId,
      t.teammateId,
    ),
    index('session_assignment_teammate_idx').on(t.teammateId, t.claudeSessionId),
  ],
)
