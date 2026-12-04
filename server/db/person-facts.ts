// why(provider): Drizzle wraps raw-SQL errors in DrizzleQueryError with the SQLSTATE on .cause, while the query builder can surface the bare error; check both.
import { sql, type SQL } from 'drizzle-orm'

export function hasSignedInSql(alias: SQL): SQL {
  return sql`${alias}.signed_in_at IS NOT NULL`
}

export function breaksUsageDownSql(alias: SQL): SQL {
  return sql`(${alias}.signed_in_at IS NOT NULL OR ${alias}.device_confirmed_at IS NOT NULL)`
}

export function m365OnlyPersonSql(alias: SQL): SQL {
  return sql`(${alias}.source = 'm365' AND ${alias}.signed_in_at IS NULL AND ${alias}.device_confirmed_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM actual_spend a365 WHERE a365.teammate_id = ${alias}.id))`
}

export function listedPersonSql(alias: SQL): SQL {
  return sql`(NOT ${m365OnlyPersonSql(alias)} OR public.m365_usage_visible())`
}
