import { sql, type SQL } from 'drizzle-orm'

export function endDateAssignment(endDate: string | null): SQL {
  return endDate === null ? sql`end_date = NULL` : sql`end_date = ${endDate}::timestamptz`
}
