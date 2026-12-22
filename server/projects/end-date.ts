import { sql, type SQL } from 'drizzle-orm'

export function endDateAssignment(endDate: string | null): SQL {
  return endDate === null ? sql`end_date = NULL` : sql`end_date = ${endDate}::timestamptz`
}

// why(invariant): end_date is exclusive (the project has ended from that instant), so its last day is the UTC day before 00:00; one definition, the database function the resolver views use too
export function projectLastDaySql(endDate: SQL): SQL {
  return sql`project_last_day(${endDate})`
}
