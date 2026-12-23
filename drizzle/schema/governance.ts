import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  numeric,
  integer,
  jsonb,
  timestamp,
  boolean,
  customType,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { teammate, region, orgUnit } from './identity'
import type { OpenaiBillingPlan } from '../../scripts/openai-billing-plan'

const tstzrange = customType<{ data: string }>({
  dataType() {
    return 'tstzrange'
  },
})

export const rateCard = pgTable('rate_card', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  scopeKey: text('scope_key').notNull(),
  effective: tstzrange('effective').notNull(),
  basis: text('basis').notNull(),
  provenance: jsonb('provenance').notNull(),
  version: integer('version').notNull().default(1),
  regionId: uuid('region_id').references(() => region.id),
  couId: uuid('cou_id').references(() => orgUnit.id),
  createdBy: uuid('created_by').references(() => teammate.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
})

export const rateLine = pgTable(
  'rate_line',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    rateCardId: uuid('rate_card_id')
      .notNull()
      .references(() => rateCard.id, { onDelete: 'cascade' }),
    unit: text('unit').notNull(),
    unitQty: numeric('unit_qty', { precision: 20, scale: 6 }).notNull(),
    unitCostUsd: numeric('unit_cost_usd', { precision: 14, scale: 8 }).notNull(),
    model: text('model'),
    notes: text('notes'),
    // why(invariant): null is an Auto line the refresh keeps; the default marks any writer that does not say as a person, whose line the refresh never touches.
    handSetAt: timestamp('hand_set_at', { withTimezone: true }).defaultNow(),
  },
  (t) => [uniqueIndex('rate_line_card_unit_model_unique').on(t.rateCardId, t.unit, t.model)],
)

export const allocation = pgTable('allocation', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  scopeType: text('scope_type').notNull(),
  scopeId: uuid('scope_id'),
  tool: text('tool'),
  teammateId: uuid('teammate_id').references(() => teammate.id),
  budgetUsd: numeric('budget_usd', { precision: 14, scale: 2 }).notNull(),
  effective: tstzrange('effective').notNull(),
  allocationKind: text('allocation_kind').notNull().default('baseline'),
  createdBy: uuid('created_by').references(() => teammate.id),
  auditEventId: uuid('audit_event_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdEventId: uuid('created_event_id'),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
})

export const limitPolicy = pgTable('limit_policy', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  scopeType: text('scope_type').notNull(),
  scopeId: uuid('scope_id').notNull(),
  limitKind: text('limit_kind').notNull(),
  thresholdUsd: numeric('threshold_usd', { precision: 14, scale: 2 }).notNull(),
  windowSeconds: integer('window_seconds'),
  competencyTierScale: numeric('competency_tier_scale', { precision: 4, scale: 2 }),
  effective: tstzrange('effective').notNull(),
})

export const tierAssignment = pgTable('tier_assignment', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  tier: text('tier').notNull(),
  effective: tstzrange('effective').notNull(),
  assessedBy: uuid('assessed_by').references(() => teammate.id),
  evidenceLink: text('evidence_link'),
  auditEventId: uuid('audit_event_id').notNull(),
  source: text('source').notNull().default('manual'),
  isPinned: boolean('is_pinned').notNull().default(true),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
})

const datemultirange = customType<{ data: string }>({ dataType: () => 'datemultirange' })

export const providerEnterprise = pgTable(
  'provider_enterprise',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    provider: text('provider').notNull(),
    externalId: text('external_id').notNull(),
    displayName: text('display_name').notNull(),
    reconciliationMode: text('reconciliation_mode').notNull().default('indicative'),
    billing: text('billing').notNull().default('tracked'),
    credentialSecretName: text('credential_secret_name'),
    flatSeatPriceUsd: numeric('flat_seat_price_usd', { precision: 14, scale: 6 }),
    includedAllowanceUsd: numeric('included_allowance_usd', { precision: 14, scale: 6 }),
    githubAppId: text('github_app_id'),
    openaiBillingPlan: text('openai_billing_plan').$type<OpenaiBillingPlan>(),
    openaiCharged: datemultirange('openai_charged').notNull().default('{}'),
    openaiBillDue: datemultirange('openai_bill_due').notNull().default('{}'),
    openaiBillRead: datemultirange('openai_bill_read').notNull().default('{}'),
    openaiOnCredits: datemultirange('openai_on_credits').notNull().default('{}'),
    openaiBillRereadAt: timestamp('openai_bill_reread_at', { withTimezone: true }),
    overageAllocationPolicy: text('overage_allocation_policy').notNull().default('consumption-share'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('provider_enterprise_unique').on(t.provider, t.externalId),
  ],
)

export const providerOrg = pgTable(
  'provider_org',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    provider: text('provider').notNull(),
    externalOrgId: text('external_org_id').notNull(),
    displayName: text('display_name').notNull(),
    reconciliationMode: text('reconciliation_mode').notNull().default('indicative'),
    billing: text('billing').notNull().default('tracked'),
    apiKind: text('api_kind'),
    regionId: uuid('region_id').references(() => region.id),
    costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
    credentialSecretName: text('credential_secret_name'),
    providerEnterpriseId: uuid('provider_enterprise_id').references(() => providerEnterprise.id),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('provider_org_unique').on(t.provider, t.externalOrgId),
  ],
)
