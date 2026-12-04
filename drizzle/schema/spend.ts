import { sql } from 'drizzle-orm'
import {
  pgTable,
  uuid,
  text,
  bigint,
  numeric,
  date,
  jsonb,
  timestamp,
  boolean,
  customType,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { teammate, orgUnit, region } from './identity'
import { providerOrg, providerEnterprise } from './governance'

const tstzrange = customType<{ data: string }>({
  dataType() {
    return 'tstzrange'
  },
})

export const actualSpend = pgTable(
  'actual_spend',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    date: date('date').notNull(),
    tool: text('tool').notNull(),
    inputTokens: bigint('input_tokens', { mode: 'bigint' }).notNull(),
    outputTokens: bigint('output_tokens', { mode: 'bigint' }).notNull(),
    costUsd: numeric('cost_usd', { precision: 14, scale: 6 }).notNull(),
    source: text('source').notNull().default('anthropic-analytics-api'),
    category: text('category'),
    chargebackExempt: boolean('chargeback_exempt').notNull().default(false),
    pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull().defaultNow(),
    rawPayload: jsonb('raw_payload'),
    regionId: uuid('region_id').references(() => region.id),
    orgUnitId: uuid('org_unit_id').references(() => orgUnit.id),
    costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
    dimensionSource: text('dimension_source'),
    providerOrgId: uuid('provider_org_id').references(() => providerOrg.id),
    providerEnterpriseId: uuid('provider_enterprise_id').references(() => providerEnterprise.id),
    governanceKeyStatus: text('governance_key_status'),
    governanceVerdictSource: text('governance_verdict_source'),
  },
  (t) => [
    uniqueIndex('actual_spend_teammate_date_tool_source_unique').on(
      t.teammateId,
      t.date,
      t.tool,
      t.source,
    ),
  ],
)

export const spillRecord = pgTable('spill_record', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  workspaceId: text('workspace_id').notNull(),
  invoicePeriod: tstzrange('invoice_period').notNull(),
  invoiceTotalUsd: numeric('invoice_total_usd', { precision: 14, scale: 2 }).notNull(),
  attributedTotalUsd: numeric('attributed_total_usd', { precision: 14, scale: 2 }).notNull(),
  costOwningUnitId: uuid('cost_owning_unit_id')
    .notNull()
    .references(() => orgUnit.id),
  shadowMode: boolean('shadow_mode').notNull().default(false),
  reconciliationState: text('reconciliation_state').notNull().default('open'),
})
