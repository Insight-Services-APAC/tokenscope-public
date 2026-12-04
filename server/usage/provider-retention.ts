import { sql } from 'drizzle-orm'

export const DEFAULT_PROVIDER_RETENTION_MONTHS = 13

export function providerRetentionMonths(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PROVIDER_LANE_RETENTION_MONTHS
  const n = Number(raw ?? DEFAULT_PROVIDER_RETENTION_MONTHS)
  return Number.isFinite(n) ? Math.trunc(n) : DEFAULT_PROVIDER_RETENTION_MONTHS
}

export const PROVIDER_ARCHIVE_FLOOR_SQL = sql`COALESCE(
  (SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date)`
