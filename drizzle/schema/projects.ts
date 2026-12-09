import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  boolean,
  jsonb,
  timestamp,
  numeric,
  integer,
  customType,
} from 'drizzle-orm/pg-core'
import { region, orgUnit, teammate } from './identity'

const tstzrange = customType<{ data: string }>({
  dataType() {
    return 'tstzrange'
  },
})

export const project = pgTable('project', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  code: text('code').notNull().unique(),
  codeHash: text('code_hash').notNull().unique(),
  displayName: text('display_name').notNull(),
  clientFacingName: text('client_facing_name'),
  type: text('type').notNull(),
  regionId: uuid('region_id')
    .notNull()
    .references(() => region.id),
  costOwningUnitId: uuid('cost_owning_unit_id')
    .notNull()
    .references(() => orgUnit.id),
  finSystem: text('fin_system'),
  finSystemId: text('fin_system_id'),
  wbsCode: text('wbs_code'),
  isAuthorised: boolean('is_authorised').notNull().default(true),
  isOnboarded: boolean('is_onboarded').notNull().default(false),
  allocationMode: text('allocation_mode').notNull().default('shared_pool'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  endDate: timestamp('end_date', { withTimezone: true }),
  pursuitOutcome: text('pursuit_outcome'),
  metadata: jsonb('metadata'),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
})

export const projectLifecyclePolicy = pgTable('project_lifecycle_policy', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  scopeType: text('scope_type').notNull(),
  scopeId: uuid('scope_id').references(() => region.id),
  graceHours: integer('grace_hours').notNull(),
  warnDays: integer('warn_days').notNull(),
  updatedBy: uuid('updated_by').references(() => teammate.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const repoProjectMap = pgTable('repo_project_map', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  repoProvider: text('repo_provider').notNull(),
  repoFullName: text('repo_full_name').notNull(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => project.id),
  weight: numeric('weight', { precision: 5, scale: 4 }).notNull().default('1.0'),
  effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull().defaultNow(),
  effectiveTo: timestamp('effective_to', { withTimezone: true }),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
})

export const projectAssignment = pgTable('project_assignment', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  projectId: uuid('project_id')
    .notNull()
    .references(() => project.id),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  effective: tstzrange('effective').notNull(),
  role: text('role').notNull().default('member'),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
})
