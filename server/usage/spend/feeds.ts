import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { ingestOnlyToolsSql, providerFeedName } from '../../../shared/usage/provider-capabilities'
import type { LateFeed } from '../../../shared/usage/late-feeds'
import { aiToolClassOf } from '../../../shared/usage/me-ai-budget'
import { ANTHROPIC_PULL_SOURCE_PREFIX } from '../../billed/billed-settled'
import { monthStartIso } from '../../utils/period'
import { ACTUAL_SPEND_PULL_REACH_DAYS, GITHUB_USAGE_PULL_REACH_DAYS, githubUsageSourceSql } from '../source-observation'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const DAY_MS = 86_400_000

type FeedPull = { provider: string; pulled_at: string }

// why(invariant): late is the age of the source's own last complete pull, and the reach counts back from that pull: someone who stopped using a tool is told nothing, and a feed down for weeks keeps its notice. A disconnected source is gone, not late.
const lateFeedPullsSql = (feeds: SQL): SQL => sql`(
  SELECT jsonb_agg(jsonb_build_object('provider', l.provider, 'pulled_at', l.pulled_at) ORDER BY l.provider)
    FROM (
      SELECT c.provider, MIN(o.observed_at) AS pulled_at
        FROM (${feeds}) f
        JOIN (
          SELECT provider, ${ANTHROPIC_PULL_SOURCE_PREFIX}::text || ':' || external_org_id AS source
            FROM provider_org
           WHERE provider = 'anthropic' AND reconciliation_mode = 'reconciled'
          UNION ALL
          SELECT provider, ${githubUsageSourceSql(sql`external_id`)}
            FROM provider_enterprise
           WHERE provider = 'github' AND reconciliation_mode = 'reconciled'
        ) c ON c.source = f.source
        JOIN provider_source_observation o ON o.kind = 'pull' AND o.source = f.source
       WHERE f.provider_only_day >= (o.observed_at AT TIME ZONE 'UTC')::date - ${ACTUAL_SPEND_PULL_REACH_DAYS}::int
       GROUP BY c.provider
    ) l
)`

// why(provider): both feeds are pulled at least hourly, so a whole day without a complete pull is a stopped feed, not the usual gap between two.
export function lateFeedsOf(pulls: readonly FeedPull[] | null | undefined, now: Date): LateFeed[] {
  return (pulls ?? [])
    .flatMap((p) => {
      const days = Math.floor((now.getTime() - Date.parse(p.pulled_at)) / DAY_MS)
      const named = providerFeedName(p.provider)
      return named && days >= 1 ? [{ ...named, days, since: new Date(p.pulled_at).toISOString().slice(0, 10) }] : []
    })
    .sort((a, b) => b.days - a.days || a.name.localeCompare(b.name))
}

const GITHUB_LAST_DAY = sql`(SELECT MAX(f.last_day)::text FROM feeds f WHERE f.feed = 'github-usage')`

// why(provider): incomplete Copilot coverage concerns only someone with Copilot usage of their own this month or last; last month counts because this month's may be the part that is missing.
export function usedCopilotLately(toolsThisMonth: readonly string[], githubLastDay: string | null, now: Date): boolean {
  const lastMonthStart = monthStartIso(new Date(Date.parse(monthStartIso(now)) - DAY_MS)).slice(0, 10)
  return (githubLastDay !== null && githubLastDay >= lastMonthStart) || toolsThisMonth.some((t) => aiToolClassOf(t) === 'github-copilot')
}

export async function getMyProviderTruthMtd(tx: Tx, teammateId: string, now: Date = new Date()): Promise<string> {
  return (await readProviderMonth(tx, teammateId, now, null)).usd
}

// why(perf): Home's late feeds and the last day GitHub reported ride its provider total, so neither costs Home a read.
export async function getMyProviderMonth(
  tx: Tx,
  teammateId: string,
  now: Date,
): Promise<{ usd: string; lateFeeds: LateFeed[]; githubLastDay: string | null }> {
  const { usd, pulls, githubLastDay } = await readProviderMonth(tx, teammateId, now, providerFeedsSql(teammateId))
  return { usd, lateFeeds: lateFeedsOf(pulls, now), githubLastDay }
}

async function readProviderMonth(tx: Tx, teammateId: string, now: Date, feeds: SQL | null) {
  const monthStart = monthStartIso(now).slice(0, 10)
  const today = new Date(now.getTime()).toISOString().slice(0, 10)
  const rows = await tx.execute<{ usd: string; pulls: FeedPull[] | null; github_last_day: string | null }>(sql`
    ${feeds ? sql`WITH feeds AS (${feeds})` : sql``}
    SELECT COALESCE((
      SELECT SUM(usage_usd) FROM v_teammate_usage_daily
      WHERE teammate_id = ${teammateId}::uuid
        AND day >= ${monthStart}::date
        AND day <= ${today}::date
    ), 0)::text AS usd,
    ${feeds ? lateFeedPullsSql(sql`SELECT * FROM feeds`) : sql`NULL`} AS pulls,
    ${feeds ? GITHUB_LAST_DAY : sql`NULL`} AS github_last_day
  `)
  const row = [...rows][0]
  return { usd: Number(row?.usd ?? 0).toFixed(2), pulls: row?.pulls ?? null, githubLastDay: row?.github_last_day ?? null }
}

// why(provider): one row per source the person has rows from. `provider_only_day` is the last day of usage that only the provider reports: every Copilot day, and Claude outside Claude Code.
const providerFeedsSql = (teammateId: string): SQL => sql`
  SELECT 'spend' AS feed, a.source, MAX(a.pulled_at) AS written_at, MAX(a.date) AS last_day,
         MAX(a.date) FILTER (WHERE a.tool IN (${ingestOnlyToolsSql()})) AS provider_only_day
    FROM actual_spend a
   WHERE a.teammate_id = ${teammateId}::uuid
   GROUP BY a.source
  UNION ALL
  SELECT 'github-usage', ${githubUsageSourceSql(sql`r.enterprise_ref`)}, MAX(r.computed_at), MAX(r.period_date), MAX(r.period_date)
    FROM reconciliation_record r
   WHERE r.teammate_id = ${teammateId}::uuid AND r.provider = 'github'
   GROUP BY r.enterprise_ref`

export async function getMyProviderFeedFreshness(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
): Promise<{ minutes: number | null; lateFeeds: LateFeed[]; githubLastDay: string | null }> {
  const rows = await tx.execute<{ minutes: string | null; pulls: FeedPull[] | null; github_last_day: string | null }>(sql`
    WITH feeds AS (${providerFeedsSql(teammateId)})
    SELECT (
      SELECT FLOOR(EXTRACT(EPOCH FROM (now() - MIN(per_feed.at))) / 60)::text
        FROM (
          SELECT MAX(GREATEST(f.written_at, o.observed_at)) AS at
            FROM feeds f
            LEFT JOIN provider_source_observation o
              ON o.kind = 'pull' AND o.source = f.source
             AND f.last_day >= (now() AT TIME ZONE 'UTC')::date
                 - (CASE f.feed WHEN 'spend' THEN ${ACTUAL_SPEND_PULL_REACH_DAYS}::int ELSE ${GITHUB_USAGE_PULL_REACH_DAYS}::int END)
           GROUP BY f.feed
        ) per_feed
    ) AS minutes,
    ${lateFeedPullsSql(sql`SELECT * FROM feeds`)} AS pulls,
    ${GITHUB_LAST_DAY} AS github_last_day
  `)
  const row = [...rows][0]
  return {
    minutes: row?.minutes == null ? null : Math.max(0, Number(row.minutes)),
    lateFeeds: lateFeedsOf(row?.pulls, now),
    githubLastDay: row?.github_last_day ?? null,
  }
}
