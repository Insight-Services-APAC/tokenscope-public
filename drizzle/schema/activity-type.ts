import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, boolean, integer, timestamp } from 'drizzle-orm/pg-core'
import { region, teammate } from './identity'

export const activityType = pgTable('activity_type', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  regionId: uuid('region_id').references(() => region.id),
  label: text('label').notNull(),
  isStandard: boolean('is_standard').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  part: text('part'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const taggingGuidance = pgTable('tagging_guidance', {
  regionId: uuid('region_id').primaryKey().references(() => region.id),
  body: text('body').notNull(),
  updatedBy: uuid('updated_by').references(() => teammate.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
