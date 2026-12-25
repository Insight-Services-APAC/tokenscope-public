import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { SpendWindow } from './complete-spend'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

export interface CopilotByRepositoryLine {
  month: string
  repository: string | null
  cost_usd: string
}

export interface CopilotByRepository {
  bound_repositories: number
  lines: CopilotByRepositoryLine[]
}

// why(invariant): context only. These dollars are already on people's days and in the pooled bill, so nothing here is added to the project total, budget burn, alerts or anyone's My usage.
export async function fetchProjectCopilotByRepository(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  settledThrough: string,
  named: boolean,
): Promise<CopilotByRepository> {
  // why(invariant): a binding and a billing row meet on the repo fingerprint (SHA-256 of github.com/owner/name, lower-cased), never on a name; effective_from and effective_to are the exact instants it was bound and removed.
  const bound = await db.execute<{ repository: string | null; fingerprint: string }>(sql`
    SELECT min(repo_full_name) AS repository, repo_fingerprint AS fingerprint
      FROM repo_project_map
     WHERE project_id = ${projectId}::uuid
       -- why(invariant): a binding made from Home knows only the fingerprint (provider unknown); the fingerprint alone decides the match, so it meets the bill the same way.
       AND lower(repo_provider) IN ('github', 'unknown')
       AND repo_fingerprint IS NOT NULL
       AND effective_from < ${window.endIso}::timestamptz
       AND (effective_to IS NULL OR effective_to > ${window.startIso}::timestamptz)
     GROUP BY repo_fingerprint
  `)
  const repos = [...bound]
  if (repos.length === 0) return { bound_repositories: 0, lines: [] }

  const keys = repos.map((r) => r.fingerprint)
  const nameByKey = new Map(repos.map((r) => [r.fingerprint, r.repository]))
  // why(rbac): a viewer who may not see repository names gets one amount per month.
  const repoKey = named ? sql`s.repo_fingerprint` : sql`NULL::text`
  const rows = await db.execute<{ month: string; fingerprint: string | null; cost_usd: string }>(sql`
    SELECT to_char(s.month, 'YYYY-MM-DD') AS month, ${repoKey} AS fingerprint, sum(s.net_usd)::text AS cost_usd
      FROM copilot_repo_spend s
     WHERE s.repo_fingerprint = ANY(${sql.param(keys)}::text[])
       AND s.month >= date_trunc('month', ${window.startIso}::timestamptz AT TIME ZONE 'UTC')::date
       AND s.month < ${window.endIso}::timestamptz AT TIME ZONE 'UTC'
       AND (s.month + interval '1 month')::date <= (${settledThrough}::date + 1)
       -- why(invariant): only finished UTC months show (the server's last settled day is on or after the month's last day), so month-to-date never reads as a whole month; the bill is monthly, so a month counts for this project only when its binding covered the whole month; a repository moved mid-month or to another project shows nothing for that month rather than a guess.
       AND EXISTS (
         SELECT 1 FROM repo_project_map m
          WHERE m.project_id = ${projectId}::uuid
            AND lower(m.repo_provider) IN ('github', 'unknown')
            AND m.repo_fingerprint = s.repo_fingerprint
            AND m.effective_from <= (s.month::timestamp AT TIME ZONE 'UTC')
            AND (m.effective_to IS NULL OR m.effective_to >= ((s.month + interval '1 month')::timestamp AT TIME ZONE 'UTC')))
     GROUP BY 1, 2
     ORDER BY 1 DESC, sum(s.net_usd) DESC, 2
  `)
  return {
    bound_repositories: repos.length,
    lines: [...rows].map((r) => ({
      month: r.month,
      repository: r.fingerprint === null ? null : (nameByKey.get(r.fingerprint) ?? r.fingerprint),
      cost_usd: Number(r.cost_usd).toFixed(2),
    })),
  }
}
