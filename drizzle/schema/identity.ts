import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  bigint,
  numeric,
  jsonb,
  timestamp,
  uniqueIndex,
  customType,
  primaryKey,
} from 'drizzle-orm/pg-core'

const ltree = customType<{ data: string }>({
  dataType() {
    return 'ltree'
  },
})

export const region = pgTable('region', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  code: text('code').notNull().unique(),
  displayName: text('display_name').notNull(),
})

export const orgUnit = pgTable(
  'org_unit',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    regionId: uuid('region_id')
      .notNull()
      .references(() => region.id),
    parentId: uuid('parent_id'),
    path: ltree('path').notNull(),
    code: text('code').notNull(),
    displayName: text('display_name').notNull(),
    unitType: text('unit_type').notNull(),
    isCostOwningUnit: boolean('is_cost_owning_unit').notNull().default(false),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    financeCode: text('finance_code'),
    metadata: jsonb('metadata'),
    source: text('source').notNull().default('manual'),
    isPinned: boolean('is_pinned').notNull().default(true),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('org_unit_region_code_unique').on(t.regionId, t.code)],
)

export const teammate = pgTable('teammate', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  entraOid: text('entra_oid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  regionId: uuid('region_id')
    .notNull()
    .references(() => region.id),
  orgUnitId: uuid('org_unit_id')
    .notNull()
    .references(() => orgUnit.id),
  role: text('role').notNull().default('developer'),
  competencyTier: text('competency_tier'),
  provisional: boolean('provisional').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  metadata: jsonb('metadata'),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  emitRevokedAt: timestamp('emit_revoked_at', { withTimezone: true }),
  signedInAt: timestamp('signed_in_at', { withTimezone: true }),
  deviceConfirmedAt: timestamp('device_confirmed_at', { withTimezone: true }),
  personalRemovedAt: timestamp('personal_removed_at', { withTimezone: true }),
  emailKey: text('email_key'),
})

export const couOwner = pgTable('cou_owner', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  orgUnitId: uuid('org_unit_id')
    .notNull()
    .references(() => orgUnit.id),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  assignedBy: uuid('assigned_by').references(() => teammate.id),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: uuid('revoked_by').references(() => teammate.id),
})

export const directoryRoster = pgTable('directory_roster', {
  oid: text('oid').primaryKey(),
  mail: text('mail'),
  upn: text('upn'),
  displayName: text('display_name').notNull(),
  guest: boolean('guest').notNull().default(false),
  department: text('department'),
  companyName: text('company_name'),
  country: text('country'),
  officeLocation: text('office_location'),
  state: text('state'),
  costCenter: text('cost_center'),
  managerOid: text('manager_oid'),
  managerEmail: text('manager_email'),
  managerName: text('manager_name'),
  assignedSkuIds: text('assigned_sku_ids').array(),
  jobTitle: text('job_title'),
  division: text('division'),
})

export const directoryRosterPending = pgTable('directory_roster_pending', {
  oid: text('oid').primaryKey(),
  mail: text('mail'),
  upn: text('upn'),
  displayName: text('display_name').notNull(),
  guest: boolean('guest').notNull().default(false),
  department: text('department'),
  companyName: text('company_name'),
  country: text('country'),
  officeLocation: text('office_location'),
  state: text('state'),
  costCenter: text('cost_center'),
  managerOid: text('manager_oid'),
  managerEmail: text('manager_email'),
  managerName: text('manager_name'),
  assignedSkuIds: text('assigned_sku_ids').array(),
  jobTitle: text('job_title'),
  division: text('division'),
})

export const directoryRosterRead = pgTable('directory_roster_read', {
  singleton: boolean('singleton').primaryKey().default(true),
  readAt: timestamp('read_at', { withTimezone: true }),
  users: integer('users').notNull().default(0),
  pages: integer('pages').notNull().default(0),
  attemptedAt: timestamp('attempted_at', { withTimezone: true }),
  attemptError: text('attempt_error'),
  pageSize: integer('page_size').notNull().default(999),
  pendingNextLink: text('pending_next_link'),
  pendingStartedAt: timestamp('pending_started_at', { withTimezone: true }),
  pendingPages: integer('pending_pages').notNull().default(0),
  pendingUsers: integer('pending_users').notNull().default(0),
  pendingMs: bigint('pending_ms', { mode: 'number' }).notNull().default(0),
  readingUntil: timestamp('reading_until', { withTimezone: true }),
  readingBy: uuid('reading_by'),
})

export const directoryRegionRule = pgTable(
  'directory_region_rule',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    attribute: text('attribute').notNull(),
    matchMode: text('match_mode').notNull().default('exact'),
    matchValue: text('match_value').notNull(),
    matchValueRaw: text('match_value_raw').notNull(),
    regionId: uuid('region_id')
      .notNull()
      .references(() => region.id),
    orgUnitId: uuid('org_unit_id'),
    createdBy: uuid('created_by').references(() => teammate.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('directory_region_rule_attr_value_unique').on(t.attribute, t.matchValue)],
)

export const regionLeader = pgTable('region_leader', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  regionId: uuid('region_id')
    .notNull()
    .references(() => region.id),
  leaderOid: text('leader_oid').notNull(),
  leaderEmail: text('leader_email').notNull(),
  kind: text('kind').notNull().default('region-svp'),
  displayName: text('display_name'),
  addedBy: uuid('added_by').references(() => teammate.id),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: uuid('revoked_by').references(() => teammate.id),
})

export const teammateIdentityMap = pgTable('teammate_identity_map', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id, { onDelete: 'cascade' }),
  system: text('system').notNull(),
  identifier: text('identifier').notNull(),
  identifierKind: text('identifier_kind').notNull(),
  isCanonical: boolean('is_canonical').notNull().default(false),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  githubLogin: text('github_login'),
  enterpriseSlug: text('enterprise_slug'),
  licenseOrg: text('license_org'),
  ssoEmail: text('sso_email'),
  billingRelationship: text('billing_relationship').notNull().default('indicative'),
  metadata: jsonb('metadata'),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  isEnterprise: boolean('is_enterprise').notNull().default(false),
  subscriptionType: text('subscription_type'),
  monthlyCostUsd: numeric('monthly_cost_usd', { precision: 10, scale: 2 }),
}, (t) => [
  uniqueIndex('teammate_identity_map_identity_unique').on(t.system, t.enterpriseSlug, t.identifier),
])

export const reportingLineSetting = pgTable('reporting_line_setting', {
  singleton: boolean('singleton').primaryKey().default(true),
  jobFunctionField: text('job_function_field').notNull().default('job_title'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => teammate.id),
  builtAt: timestamp('built_at', { withTimezone: true }),
  people: integer('people').notNull().default(0),
})

export const reportingLine = pgTable('reporting_line', {
  oid: text('oid').primaryKey(),
  parentOid: text('parent_oid'),
  displayName: text('display_name').notNull(),
  jobFunction: text('job_function'),
})

export const reportingLineChain = pgTable(
  'reporting_line_chain',
  {
    ancestorOid: text('ancestor_oid').notNull(),
    descendantOid: text('descendant_oid').notNull(),
    depth: integer('depth').notNull(),
  },
  (t) => [primaryKey({ columns: [t.ancestorOid, t.descendantOid] })],
)

export const reportingLineGuest = pgTable('reporting_line_guest', {
  oid: text('oid').primaryKey(),
})
