import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, date, numeric, bigint, integer, timestamp, index, uniqueIndex, jsonb } from 'drizzle-orm/pg-core'
import { teammate } from './identity'
import { project } from './projects'

const usd = (name: string) => numeric(name, { precision: 14, scale: 6 })
const lever = (name: string) => usd(name).notNull().default('0')

export const finopsLeverDay = pgTable(
  'finops_lever_day',
  {
    day: date('day').notNull(),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => project.id, { onDelete: 'cascade' }),
    spendUsd: usd('spend_usd').notNull(),
    r1LowUsd: lever('r1_low_usd'),
    r1HighUsd: lever('r1_high_usd'),
    r2LowUsd: lever('r2_low_usd'),
    r2HighUsd: lever('r2_high_usd'),
    r3LowUsd: lever('r3_low_usd'),
    r3HighUsd: lever('r3_high_usd'),
    r4LowUsd: lever('r4_low_usd'),
    r4HighUsd: lever('r4_high_usd'),
    r5LowUsd: lever('r5_low_usd'),
    r5HighUsd: lever('r5_high_usd'),
    r9LowUsd: lever('r9_low_usd'),
    r9HighUsd: lever('r9_high_usd'),
    combinedLowUsd: lever('combined_low_usd'),
    combinedHighUsd: lever('combined_high_usd'),
    practiceLevers: text('practice_levers').array().notNull().default(sql`'{}'`),
    findings: jsonb('findings').notNull().default(sql`'[]'::jsonb`),
    promptTokens: bigint('prompt_tokens', { mode: 'number' }),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }),
    classifiedUsd: usd('classified_usd'),
    frontierUsd: usd('frontier_usd'),
    activeDays: integer('active_days'),
    daySpendsUsd: usd('day_spends_usd').array(),
    anomalyUsd: usd('anomaly_usd'),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('finops_lever_day_key').on(
      t.day,
      t.teammateId,
      sql`coalesce(${t.projectId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    index('finops_lever_day_project_idx')
      .on(t.projectId, t.day)
      .where(sql`${t.projectId} IS NOT NULL`),
  ],
)

export const finopsLeverRun = pgTable('finops_lever_run', {
  day: date('day').primaryKey(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
  people: integer('people').notNull(),
  history: jsonb('history').notNull(),
})

export const finopsPracticeDay = pgTable('finops_practice_day', {
  day: date('day').primaryKey(),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  body: jsonb('body').notNull(),
})
