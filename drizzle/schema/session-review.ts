import { pgTable, uuid, text, timestamp, jsonb, primaryKey } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const sessionReview = pgTable(
  'session_review',
  {
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    itemId: text('item_id').notNull(),
    checkedLabels: text('checked_labels'),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    undo: jsonb('undo'),
    undoAfter: text('undo_after'),
    changedAt: timestamp('changed_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.teammateId, t.source, t.itemId] })],
)
