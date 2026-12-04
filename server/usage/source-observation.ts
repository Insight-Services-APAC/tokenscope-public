import { sql, type SQL } from 'drizzle-orm'

export type SourceObservationKind = 'pull' | 'transform'

export const ANTHROPIC_REVISION_WINDOW_DAYS = 30

export const ACTUAL_SPEND_PULL_REACH_DAYS = 31
export const GITHUB_USAGE_PULL_REACH_DAYS = 1

export function pullCoversRecentWindow(
  window: { startingAt: string; endingAt: string },
  windowDays: number,
  now: Date = new Date(),
): boolean {
  const day = (offset: number) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    d.setUTCDate(d.getUTCDate() - offset)
    return d.toISOString().slice(0, 10)
  }
  return window.startingAt <= day(windowDays) && window.endingAt >= day(1)
}

export const githubUsageSourceSql = (enterpriseRef: SQL): SQL => sql`('github-usage:' || ${enterpriseRef})`
export const githubUsageSource = (enterpriseRef: string): string => `github-usage:${enterpriseRef}`

export async function recordSourceObserved(
  db: { execute: (query: SQL) => PromiseLike<unknown> },
  kind: SourceObservationKind,
  source: string,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO provider_source_observation (kind, source, observed_at)
    VALUES (${kind}, ${source}, clock_timestamp())
    ON CONFLICT (kind, source)
    DO UPDATE SET observed_at = GREATEST(provider_source_observation.observed_at, EXCLUDED.observed_at)
  `)
}
