import { pgTable, boolean, date, numeric, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { teammate } from './identity'

export const reportingSnapshot = pgTable('reporting_snapshot', {
  periodMonth: date('period_month').primaryKey(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  closedBy: uuid('closed_by').references(() => teammate.id),
  basis: text('basis').notNull().default('project-homed'),
  snapshotVersion: smallint('snapshot_version').notNull().default(1),
  attributedUsd: numeric('attributed_usd', { precision: 14, scale: 6 }).notNull().default('0'),
  chargeableUsd: numeric('chargeable_usd', { precision: 14, scale: 6 }).notNull().default('0'),
  exemptUsd: numeric('exempt_usd', { precision: 14, scale: 6 }).notNull().default('0'),
  unitsRecorded: boolean('units_recorded').notNull().default(false),
})

export const reportingSnapshotCharge = pgTable('reporting_snapshot_charge', {
  periodMonth: date('period_month').notNull().references(() => reportingSnapshot.periodMonth, { onDelete: 'cascade' }),
  costOwningUnitId: uuid('cost_owning_unit_id'),
  regionId: uuid('region_id'),
  tool: text('tool'),
  chargeUsd: numeric('charge_usd', { precision: 14, scale: 6 }).notNull(),
})
