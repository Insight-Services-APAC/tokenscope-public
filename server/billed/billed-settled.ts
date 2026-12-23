import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { ANTHROPIC_REVISION_WINDOW_DAYS } from '../usage/source-observation'
import { M365_SETTLE_DAYS, addDays, isSettled } from '../m365/days'
import { BILLED_COVERAGE_PROVIDERS, type BilledCoverageProvider } from './billed-classes'
import { openaiWorkspaceDaysSql } from '../usage/spend/openai-unread'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const SETTLE_LAG_DAYS = M365_SETTLE_DAYS

export const ANTHROPIC_PULL_SOURCE_PREFIX = 'anthropic-analytics-api'
export const COPILOT_BILL_SOURCE_PREFIX = 'copilot-pool-bill'

const PULL_SOURCE_PREFIX: Record<BilledCoverageProvider, string> = {
  anthropic: ANTHROPIC_PULL_SOURCE_PREFIX,
  github: COPILOT_BILL_SOURCE_PREFIX,
}

export const copilotBillSource = (enterpriseId: string): string => `${COPILOT_BILL_SOURCE_PREFIX}:${enterpriseId}`

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10)
}

export const addDaysIso = addDays

export interface ProviderSettled {
  settledThrough: string | null
  completeDays: string[]
  settledDays: string[]
}

export type BilledSettled = Record<BilledCoverageProvider, ProviderSettled>

export function settledOf(completeDays: readonly string[], now: Date): ProviderSettled {
  const today = utcDay(now)
  const sorted = [...completeDays].sort()
  const settledDays = sorted.filter((d) => isSettled(d, today))
  return { settledThrough: contiguousThrough(settledDays), completeDays: sorted, settledDays }
}

// why(invariant): "settled through D" must mean no covered gap before D. The first unbroken run of settled days from the earliest covered one ends at D; a later run is not claimed, because a hole between them is a day the bill is not yet known for.
export function contiguousThrough(sortedDays: readonly string[]): string | null {
  let last: string | null = null
  for (const d of sortedDays) {
    if (last !== null && d !== addDays(last, 1)) break
    last = d
  }
  return last
}

// why(provider): the sources a provider's coverage depends on. A source that should have answered and never did blocks coverage; it is never ignored. Anthropic: each reconciled provider_org (the poller's own registry) plus any source, scoped or the legacy org-less one, with spend inside the window being computed. Spend outside the window (a deleted org's old rows, a retired legacy source) never blocks new coverage. GitHub: each reconciled enterprise.
export function expectedSources(provider: BilledCoverageProvider, since: string): SQL {
  if (provider === 'anthropic') {
    return sql`SELECT ${PULL_SOURCE_PREFIX.anthropic + ':'} || external_org_id AS source FROM provider_org
                WHERE provider = 'anthropic' AND reconciliation_mode = 'reconciled'
               UNION
               SELECT DISTINCT source FROM actual_spend
                WHERE date >= ${since}::date
                  AND (source = ${PULL_SOURCE_PREFIX.anthropic} OR source LIKE ${PULL_SOURCE_PREFIX.anthropic + ':%'})`
  }
  return sql`SELECT ${COPILOT_BILL_SOURCE_PREFIX + ':'} || id::text AS source FROM provider_enterprise
              WHERE provider = 'github' AND reconciliation_mode = 'reconciled'`
}

export async function recordBilledCoverage(db: Db, now: Date): Promise<number> {
  const since = addDaysIso(utcDay(now), -ANTHROPIC_REVISION_WINDOW_DAYS)
  let written = 0
  for (const provider of BILLED_COVERAGE_PROVIDERS) {
    const rows = await db.execute<{ n: string }>(sql`
      WITH expected AS (${expectedSources(provider, since)}),
      seen AS (
        SELECT e.source, MIN(o.observed_at) AS observed_at
          FROM expected e
          JOIN provider_source_observation o ON o.kind = 'pull' AND o.source = e.source
         GROUP BY e.source
      ),
      per_source AS (
        SELECT observed_at,
               CASE WHEN ${provider} = 'anthropic'
                    THEN (observed_at AT TIME ZONE 'UTC')::date - ${ANTHROPIC_REVISION_WINDOW_DAYS}::int
                    ELSE (date_trunc('month', observed_at AT TIME ZONE 'UTC') - interval '1 month')::date END AS first_day,
               (observed_at AT TIME ZONE 'UTC')::date - 1 AS last_day
          FROM seen
      ),
      reach AS (
        SELECT MIN(observed_at) AS at, MAX(first_day) AS first_day, MIN(last_day) AS last_day
          FROM per_source
         WHERE (SELECT COUNT(*) FROM expected) > 0
           AND (SELECT COUNT(*) FROM seen) = (SELECT COUNT(*) FROM expected)
      ),
      written AS (
        INSERT INTO billed_day_coverage (provider, day, covered_at)
        SELECT ${provider}, d::date, r.at
          FROM reach r, generate_series(r.first_day, r.last_day, interval '1 day') AS d
         WHERE r.at IS NOT NULL
        ON CONFLICT (provider, day) DO UPDATE
          SET covered_at = GREATEST(billed_day_coverage.covered_at, EXCLUDED.covered_at)
          WHERE billed_day_coverage.covered_at < EXCLUDED.covered_at
        RETURNING 1
      )
      SELECT COUNT(*)::text AS n FROM written`)
    written += Number([...rows][0]?.n ?? 0)
  }
  return written
}

export async function billedSettled(
  db: Db,
  now: Date,
  window: { from: string; to: string } = { from: addDaysIso(utcDay(now), -62), to: utcDay(now) },
): Promise<BilledSettled> {
  const rows = await db.execute<{ provider: BilledCoverageProvider; day: string }>(sql`
    SELECT provider, day::text AS day FROM billed_day_coverage
     WHERE day >= ${window.from}::date AND day < ${window.to}::date
     ORDER BY provider, day`)
  const by: Record<BilledCoverageProvider, string[]> = { anthropic: [], github: [] }
  for (const r of rows) by[r.provider].push(r.day)
  return { anthropic: settledOf(by.anthropic, now), github: settledOf(by.github, now) }
}

export interface OpenAiSettled extends ProviderSettled {
  // why(provider): false when no dollar-plan workspace is read any more, so its last day says nothing about today.
  reading: boolean
  // why(provider): the days read, and those a workspace was away from the dollar plan, where there is no dollar bill to wait for.
  coveredDays: string[]
  // why(provider): the days away alone, when no workspace has a dollar bill still to read for them, a workspace never read included: no gap in the bill, and nothing to forecast for them. Given from billFrom on, because the months an average is taken over can lie before the window.
  noBillDays: string[]
  // why(provider): the days whose OpenAI amount is known, from billFrom on: read, or with no dollar bill at all, and missing for no workspace, also not for one that is not read any more.
  knownDays: string[]
  // why(provider): the covered days that are settled. A settled run crosses the days away; an average leaves them out.
  runDays: string[]
}

// why(provider): a day is covered once a workspace read it and it is missing for no other that is still read. One connected and never read yet holds back nobody here (openaiUnread names its days), and neither does one that is not read any more.
// why(invariant): it is worked out here and not written to billed_day_coverage, whose readers in a version still running during a deploy fail on a third provider.
export async function openaiSettled(db: Db, now: Date, window: { from: string; to: string; billFrom?: string }): Promise<OpenAiSettled> {
  const first = window.billFrom !== undefined && window.billFrom < window.from ? window.billFrom : window.from
  const [row] = [
    ...(await db.execute<{ reading: boolean | null; days: { day: string; read: boolean; due: boolean; unread: boolean }[] | null }>(sql`
    WITH workspace AS (${openaiWorkspaceDaysSql})
    SELECT (SELECT bool_or(reading) FROM workspace) AS reading,
           (SELECT jsonb_agg(x ORDER BY x.day) FROM (
             SELECT d::date AS day, EXISTS (SELECT 1 FROM workspace w WHERE d::date <@ w.done) AS read,
                    EXISTS (SELECT 1 FROM workspace w WHERE w.reading AND d::date <@ w.missing) AS due,
                    EXISTS (SELECT 1 FROM workspace w WHERE d::date <@ w.missing) AS unread
               FROM generate_series(${first}::timestamp, ${window.to}::timestamp - interval '1 day', interval '1 day') AS d
              WHERE EXISTS (SELECT 1 FROM workspace w WHERE d::date <@ w.done OR (w.reading AND NOT isempty(w.done) AND d::date <@ w.away))
                AND NOT EXISTS (SELECT 1 FROM workspace w WHERE w.reading AND NOT isempty(w.done) AND d::date <@ w.missing)) x) AS days`)),
  ]
  const all = row?.days ?? []
  const days = all.filter((d) => d.day >= window.from)
  const noBillDays = all.filter((d) => !d.read && !d.due).map((d) => d.day)
  return {
    ...settledOf(days.filter((d) => d.read).map((d) => d.day), now),
    reading: row?.reading === true,
    coveredDays: days.map((d) => d.day),
    noBillDays,
    knownDays: all.filter((d) => !d.unread).map((d) => d.day),
    runDays: settledOf(days.map((d) => d.day), now).settledDays,
  }
}
