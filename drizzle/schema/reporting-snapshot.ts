import { pgTable, boolean, date, integer, numeric, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core'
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
  // why(invariant): false when the month held an OpenAI amount with no price, so chargeable_usd is only its priced part.
  chargeableComplete: boolean('chargeable_complete').notNull().default(true),
  unitsRecorded: boolean('units_recorded').notNull().default(false),
})

export const reportingSnapshotCharge = pgTable('reporting_snapshot_charge', {
  periodMonth: date('period_month').notNull().references(() => reportingSnapshot.periodMonth, { onDelete: 'cascade' }),
  costOwningUnitId: uuid('cost_owning_unit_id'),
  regionId: uuid('region_id'),
  tool: text('tool'),
  chargeUsd: numeric('charge_usd', { precision: 14, scale: 6 }).notNull(),
  complete: boolean('complete').notNull().default(true),
  unpriced: integer('unpriced').notNull().default(0),
})
