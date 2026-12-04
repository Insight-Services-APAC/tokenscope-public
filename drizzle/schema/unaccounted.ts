import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, date, numeric, bigint, timestamp, index, uniqueIndex, primaryKey } from 'drizzle-orm/pg-core'
import { teammate, region, orgUnit } from './identity'
import { project } from './projects'

export const overEmission = pgTable(
  'over_emission',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    regionId: uuid('region_id').references(() => region.id),
    orgUnitId: uuid('org_unit_id').references(() => orgUnit.id),
    day: date('day').notNull(),
    tool: text('tool').notNull(),
    otelUsd: numeric('otel_usd', { precision: 14, scale: 6 }).notNull(),
    apiUsd: numeric('api_usd', { precision: 14, scale: 6 }).notNull(),
    overUsd: numeric('over_usd', { precision: 14, scale: 6 }).notNull(),
    reason: text('reason').notNull().default('api-uncorroborated'),
    state: text('state').notNull().default('open'),
    quarantinedConversationId: text('quarantined_conversation_id'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: uuid('resolved_by').references(() => teammate.id),
    resolvedOverUsd: numeric('resolved_over_usd', { precision: 14, scale: 6 }),
    escalationNotifiedAt: timestamp('escalation_notified_at', { withTimezone: true }),
    adminDecidedBy: uuid('admin_decided_by').references(() => teammate.id, { onDelete: 'set null' }),
    adminDecidedAt: timestamp('admin_decided_at', { withTimezone: true }),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('over_emission_teammate_day_tool_unique').on(t.teammateId, t.day, t.tool)],
)

export const unaccountedUsage = pgTable(
  'unaccounted_usage',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    regionId: uuid('region_id').references(() => region.id),
    orgUnitId: uuid('org_unit_id').references(() => orgUnit.id),
    day: date('day').notNull(),
    tool: text('tool').notNull(),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull(),
    tokens: bigint('tokens', { mode: 'bigint' }).notNull().default(0n),
    credits: numeric('credits', { precision: 20, scale: 4 }),
    projectId: uuid('project_id').references(() => project.id),
    activity: text('activity'),
    projectBasis: text('project_basis'),
    source: text('source').notNull().default('api-reconciled'),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
    taggedAt: timestamp('tagged_at', { withTimezone: true }),
    taggedBy: uuid('tagged_by').references(() => teammate.id),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    dismissedCostUsd: numeric('dismissed_cost_usd', { precision: 14, scale: 6 }),
    modelGapReason: text('model_gap_reason'),
  },
  (t) => [
    uniqueIndex('unaccounted_usage_teammate_day_tool_unique').on(t.teammateId, t.day, t.tool),
    index('unaccounted_usage_teammate_day_idx').on(t.teammateId, t.day),
  ],
)

export const unaccountedUsageModel = pgTable(
  'unaccounted_usage_model',
  {
    unaccountedUsageId: uuid('unaccounted_usage_id')
      .notNull()
      .references(() => unaccountedUsage.id, { onDelete: 'cascade' }),
    model: text('model').notNull(),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull(),
    tokens: bigint('tokens', { mode: 'bigint' }).notNull().default(0n),
  },
  (t) => [primaryKey({ columns: [t.unaccountedUsageId, t.model] })],
)
