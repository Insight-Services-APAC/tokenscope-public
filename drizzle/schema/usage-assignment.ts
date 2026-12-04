import { sql } from 'drizzle-orm'
import { pgTable, uuid, text, timestamp, integer, date, jsonb, primaryKey } from 'drizzle-orm/pg-core'
import { teammate, orgUnit } from './identity'
import { project } from './projects'

export const usageAssignment = pgTable('usage_assignment', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  status: text('status').notNull().default('waiting'),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => teammate.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  replacesId: uuid('replaces_id'),
  fromDay: date('from_day').notNull(),
  toDay: date('to_day'),
  tools: text('tools').array(),
  activity: text('activity'),
  note: text('note'),
  acceptedBy: uuid('accepted_by').references(() => teammate.id),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  decidedBy: uuid('decided_by').references(() => teammate.id),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  lapseAt: timestamp('lapse_at', { withTimezone: true }),
  confirmDue: date('confirm_due'),
  endNoticeSentAt: timestamp('end_notice_sent_at', { withTimezone: true }),
  endNoticeDay: date('end_notice_day'),
  version: integer('version').notNull().default(1),
})

export const usageAssignmentShare = pgTable(
  'usage_assignment_share',
  {
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => usageAssignment.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    pct: integer('pct').notNull(),
    acceptedBy: uuid('accepted_by').references(() => teammate.id),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.assignmentId, t.projectId] })],
)

export const usageAssignmentTarget = pgTable('usage_assignment_target', {
  assignmentId: uuid('assignment_id')
    .notNull()
    .references(() => usageAssignment.id, { onDelete: 'cascade' }),
  teammateId: uuid('teammate_id').references(() => teammate.id),
  orgUnitId: uuid('org_unit_id').references(() => orgUnit.id),
})

export const usageAssignmentMember = pgTable(
  'usage_assignment_member',
  {
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => usageAssignment.id, { onDelete: 'cascade' }),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    viaUnitId: uuid('via_unit_id').references(() => orgUnit.id),
    rank: integer('rank').notNull(),
    fromDay: date('from_day').notNull(),
    toDay: date('to_day'),
  },
)

export const usageAssignmentLeave = pgTable(
  'usage_assignment_leave',
  {
    assignmentId: uuid('assignment_id')
      .notNull()
      .references(() => usageAssignment.id, { onDelete: 'cascade' }),
    teammateId: uuid('teammate_id')
      .notNull()
      .references(() => teammate.id),
    leftAt: timestamp('left_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.assignmentId, t.teammateId] })],
)

export const personDefaultProject = pgTable('person_default_project', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  tool: text('tool').notNull().default('*'),
  fromDay: date('from_day').notNull(),
  toDay: date('to_day'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const personDefaultShare = pgTable(
  'person_default_share',
  {
    defaultId: uuid('default_id')
      .notNull()
      .references(() => personDefaultProject.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    pct: integer('pct').notNull(),
  },
  (t) => [primaryKey({ columns: [t.defaultId, t.projectId] })],
)

export interface EffectiveShare {
  p: string
  pct: number
  src: string
  b: 'assigned' | 'own-default'
  act?: string
}

export const usageEffective = pgTable('usage_effective', {
  teammateId: uuid('teammate_id')
    .notNull()
    .references(() => teammate.id),
  tool: text('tool').notNull(),
  period: text('period').notNull(),
  basis: text('basis').notNull(),
  sourceId: uuid('source_id').notNull(),
  shares: jsonb('shares').$type<EffectiveShare[]>().notNull(),
})
