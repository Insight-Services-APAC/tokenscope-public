import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, numeric, date, jsonb, timestamp, index } from 'drizzle-orm/pg-core'
import { teammate, region, orgUnit } from './identity'
import { project } from './projects'
import { workerRun } from './worker-run'
import { providerOrg, providerEnterprise } from './governance'

export const reconciliationRecord = pgTable(
  'reconciliation_record',
  {
    id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
    teammateId: uuid('teammate_id').references(() => teammate.id),
    provider: text('provider').notNull(),
    enterpriseRef: text('enterprise_ref').notNull(),
    licenseOrg: text('license_org'),
    periodDate: date('period_date').notNull(),
    category: text('category').notNull(),
    scope: text('scope').notNull().default('teammate'),
    regionId: uuid('region_id').references(() => region.id),
    orgUnitId: uuid('org_unit_id').references(() => orgUnit.id),
    costOwningUnitId: uuid('cost_owning_unit_id').references(() => orgUnit.id),
    projectId: uuid('project_id').references(() => project.id),
    activity: text('activity'),
    actualQty: numeric('actual_qty', { precision: 20, scale: 6 }),
    actualUnitType: text('actual_unit_type'),
    actualUsd: numeric('actual_usd', { precision: 14, scale: 6 }).notNull(),
    otelAttributedUsd: numeric('otel_attributed_usd', { precision: 14, scale: 6 }).notNull(),
    deltaUsd: numeric('delta_usd', { precision: 14, scale: 6 }).notNull(),
    spendClass: text('spend_class').notNull(),
    indicativeReason: text('indicative_reason'),
    disposition: text('disposition').notNull(),
    status: text('status').notNull().default('proposed'),
    lagState: text('lag_state'),
    raw: jsonb('raw'),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    auditEventId: uuid('audit_event_id'),
    runId: uuid('run_id').references(() => workerRun.id),
    providerOrgId: uuid('provider_org_id').references(() => providerOrg.id),
    providerEnterpriseId: uuid('provider_enterprise_id').references(() => providerEnterprise.id),
    governanceKeyStatus: text('governance_key_status'),
  },
  (t) => [
    index('reconciliation_record_teammate_period_idx').on(t.teammateId, t.periodDate),
    index('reconciliation_record_status_idx').on(t.status),
    index('reconciliation_record_run_id_idx').on(t.runId),
  ],
)
