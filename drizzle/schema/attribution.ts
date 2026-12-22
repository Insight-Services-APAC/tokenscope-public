import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  bigint,
  numeric,
  integer,
  boolean,
  timestamp,
  date,
  jsonb,
  uniqueIndex,
  index,
  primaryKey,
} from 'drizzle-orm/pg-core'
import { region, orgUnit, teammate } from './identity'
import { project } from './projects'
import { instanceAttestation } from './instance-attestation'

export const attributionRecord = pgTable('attribution_record', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  instanceId: uuid('instance_id')
    .notNull()
    .references(() => instanceAttestation.instanceId),
  claudeSessionId: text('claude_session_id'),
  emittedInstanceId: uuid('emitted_instance_id').references(() => instanceAttestation.instanceId),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  projectId: uuid('project_id').references(() => project.id),
  regionId: uuid('region_id')
    .notNull()
    .references(() => region.id),
  orgUnitId: uuid('org_unit_id')
    .notNull()
    .references(() => orgUnit.id),
  costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
  tool: text('tool').notNull(),
  model: text('model').notNull(),
  tokenType: text('token_type').notNull(),
  tokens: bigint('tokens', { mode: 'bigint' }).notNull(),
  costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull(),
  creditQty: numeric('credit_qty', { precision: 20, scale: 6 }),
  rateCardId: uuid('rate_card_id'),
  rateCardVersion: integer('rate_card_version'),
  fidelityTier: text('fidelity_tier').notNull(),
  costBasis: text('cost_basis').notNull(),
  tsEvent: timestamp('ts_event', { withTimezone: true }).notNull(),
  tsRecorded: timestamp('ts_recorded', { withTimezone: true }).notNull().defaultNow(),
  sourceRunId: text('source_run_id'),
  isFrozen: boolean('is_frozen').notNull().default(true),
  activity: text('activity'),
  workItem: text('work_item'),
  useCase: text('use_case'),
  workSource: text('work_source'),
  projectBasis: text('project_basis'),
  querySource: text('query_source'),
  identityState: text('identity_state'),
  emittingEmail: text('emitting_email'),
  emittingOrgId: text('emitting_org_id'),
  // why(provider): 'unknown' stays distinct from 'provider-billed' so a partly classified (teammate, day, tool) cell can be detected and held.
  billingLane: text('billing_lane').notNull().default('unknown'),
  metadata: jsonb('metadata'),
}, (t) => [
  uniqueIndex('attribution_record_session_event_unique').on(
    t.instanceId,
    t.claudeSessionId,
    t.tsEvent,
    t.tokenType,
    t.model,
    t.sourceRunId,
  ),
])

export const attributionAggregate = pgTable(
  'attribution_aggregate',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    scopeType: text('scope_type').notNull(),
    scopeId: uuid('scope_id'),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
    periodKind: text('period_kind').notNull(),
    tool: text('tool'),
    model: text('model'),
    tokenType: text('token_type'),
    querySource: text('query_source'),
    totalTokens: bigint('total_tokens', { mode: 'bigint' }).notNull(),
    totalCostUsd: numeric('total_cost_usd', { precision: 14, scale: 6 }).notNull(),
    advisoryCostUsd: numeric('advisory_cost_usd', { precision: 14, scale: 6 })
      .notNull()
      .default('0'),
    recordCount: integer('record_count').notNull(),
    refreshAt: timestamp('refresh_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('attribution_aggregate_scope_unique').on(
      t.scopeType,
      t.scopeId,
      t.periodStart,
      t.periodEnd,
      t.tool,
      t.model,
      t.tokenType,
    ),
  ],
)

export const spendRollupDaily = pgTable(
  'spend_rollup_daily',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    projectId: uuid('project_id').references(() => project.id),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    regionId: uuid('region_id')
      .notNull()
      .references(() => region.id),
    orgUnitId: uuid('org_unit_id')
      .notNull()
      .references(() => orgUnit.id),
    costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
    tool: text('tool').notNull(),
    model: text('model').notNull(),
    tokenType: text('token_type').notNull(),
    activity: text('activity'),
    querySource: text('query_source'),
    totalTokens: bigint('total_tokens', { mode: 'bigint' }).notNull(),
    totalCostUsd: numeric('total_cost_usd', { precision: 14, scale: 6 }).notNull(),
    indicativeCostUsd: numeric('indicative_cost_usd', { precision: 14, scale: 6 })
      .notNull()
      .default('0'),
    recordCount: integer('record_count').notNull(),
    refreshAt: timestamp('refresh_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('spend_rollup_daily_project_period').on(t.projectId, t.periodStart),
    index('spend_rollup_daily_teammate_period').on(t.teammateId, t.periodStart),
    index('spend_rollup_daily_cou_period').on(t.costOwningUnitId, t.periodStart),
  ],
)

export const usageRollupDaily = pgTable(
  'usage_rollup_daily',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    day: date('day').notNull(),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    regionId: uuid('region_id').references(() => region.id),
    orgUnitId: uuid('org_unit_id').references(() => orgUnit.id),
    costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
    projectId: uuid('project_id').references(() => project.id),
    tool: text('tool').notNull(),
    model: text('model'),
    usageProvenance: text('usage_provenance').notNull(),
    modelGapReason: text('model_gap_reason'),
    activity: text('activity'),
    identityState: text('identity_state'),
    basis: text('basis').notNull().default('before-basis'),
    assignmentId: uuid('assignment_id'),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull(),
    tokens: bigint('tokens', { mode: 'bigint' }).notNull(),
    cacheReadTokens: bigint('cache_read_tokens', { mode: 'bigint' }).notNull().default(sql`0`),
    unpricedTokens: bigint('unpriced_tokens', { mode: 'bigint' }).notNull().default(sql`0`),
    unpricedRecords: integer('unpriced_records').notNull().default(0),
    credits: numeric('credits', { precision: 20, scale: 4 }).notNull().default('0'),
    recordCount: integer('record_count').notNull(),
    refreshAt: timestamp('refresh_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('usage_rollup_daily_day_idx').on(t.day),
    index('usage_rollup_daily_region_day_idx').on(t.regionId, t.day),
    index('usage_rollup_daily_org_unit_day_idx').on(t.orgUnitId, t.day),
    index('usage_rollup_daily_teammate_day_idx').on(t.teammateId, t.day),
  ],
)

export const usageSessionDaily = pgTable(
  'usage_session_daily',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    sessionKey: text('session_key').notNull(),
    day: date('day').notNull(),
    tool: text('tool').notNull(),
    projectId: uuid('project_id').references(() => project.id),
    projectBasis: text('project_basis'),
    activity: text('activity'),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull(),
    tokens: bigint('tokens', { mode: 'bigint' }).notNull(),
    recordCount: integer('record_count').notNull(),
    firstEvent: timestamp('first_event', { withTimezone: true }).notNull(),
    lastEvent: timestamp('last_event', { withTimezone: true }).notNull(),
    instanceId: text('instance_id').notNull(),
  },
  (t) => [
    index('usage_session_daily_teammate_day_idx').on(t.teammateId, t.day),
    index('usage_session_daily_untagged_idx')
      .on(t.teammateId, t.lastEvent.desc())
      .where(sql`${t.projectId} IS NULL`),
  ],
)

export const usageRollupRefresh = pgTable('usage_rollup_refresh', {
  teammateId: uuid('teammate_id')
    .primaryKey()
    .references(() => teammate.id),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
})

export const usageRollupSlice = pgTable(
  'usage_rollup_slice',
  {
    day: date('day').notNull(),
    tool: text('tool').notNull(),
    rebuiltAt: timestamp('rebuilt_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.tool] })],
)

export const usageRollupRebuild = pgTable('usage_rollup_rebuild', {
  id: bigint('id', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  people: uuid('people').array(),
  firstDay: date('first_day').notNull(),
  lastDay: date('last_day').notNull(),
  tool: text('tool'),
  reason: text('reason').notNull(),
  generation: bigint('generation', { mode: 'bigint' }).notNull().default(sql`1`),
  rewindDay: date('rewind_day'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().default(sql`statement_timestamp()`),
})

export const providerSourceObservation = pgTable(
  'provider_source_observation',
  {
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.source] })],
)

export const ledgerArchiveState = pgTable('ledger_archive_state', {
  id: text('id').primaryKey().default('singleton'),
  archivedThrough: timestamp('archived_through', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const spendSessionDaily = pgTable(
  'spend_session_daily',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    projectId: uuid('project_id').references(() => project.id),
    distinctSessionCount: integer('distinct_session_count').notNull(),
    refreshAt: timestamp('refresh_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('spend_session_daily_project_period').on(t.projectId, t.periodStart)],
)

export const usageSignalRecord = pgTable(
  'usage_signal_record',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => instanceAttestation.instanceId),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    tool: text('tool').notNull(),
    signalName: text('signal_name').notNull(),
    value: numeric('value', { precision: 20, scale: 4 }).notNull(),
    tsEvent: timestamp('ts_event', { withTimezone: true }).notNull(),
    tsRecorded: timestamp('ts_recorded', { withTimezone: true }).notNull().defaultNow(),
    sourceRunId: text('source_run_id'),
  },
  (t) => [index('usage_signal_record_teammate_event').on(t.teammateId, t.tsEvent)],
)
