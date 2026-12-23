import { pgTable, text, integer, timestamp, primaryKey } from 'drizzle-orm/pg-core'

export const requestTimeHour = pgTable(
  'request_time_hour',
  {
    hour: timestamp('hour', { withTimezone: true }).notNull(),
    build: text('build').notNull(),
    route: text('route').notNull(),
    bands: integer('bands').array().notNull(),
  },
  (t) => [primaryKey({ columns: [t.hour, t.build, t.route] })],
)

export const requestErrorHour = pgTable(
  'request_error_hour',
  {
    hour: timestamp('hour', { withTimezone: true }).notNull(),
    build: text('build').notNull(),
    route: text('route').notNull(),
    errorClass: text('error_class').notNull(),
    errors: integer('errors').notNull(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.hour, t.build, t.route, t.errorClass] })],
)
