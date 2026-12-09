import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { agentCostOn } from '../agent-cost/config'
import { gettingStarted, projectDay, GETTING_STARTED_DAYS, type GettingStarted, type GettingStartedFacts } from '../../shared/projects/getting-started'
import type { ServerClock } from '../../shared/reports/clock'

type Tx = PostgresJsDatabase<typeof schema>

interface FactsRow extends Record<string, unknown> {
  created_day: string
  code: string
  members: number
  sending: number
  repo_tagged: boolean
  first_day: string | null
  first_usd: string | null
}

// why(rls): RLS does not execute for the app connection, so every read below names the project; the caller has already proved the viewer manages it.
// why(invariant): first tagged usage counts only usage a person tagged (own-tag, or before the lens), never usage an assignment later placed on the project.
// why(invariant): a person counts as sending when they have a device and any usage on record; a device that never sent, or usage with no device, is not a member sending usage.
export async function loadGettingStartedFacts(tx: Tx, projectId: string, clock: ServerClock): Promise<GettingStartedFacts | null> {
  const [row] = [
    ...(await tx.execute<FactsRow>(sql`
      SELECT (p.created_at AT TIME ZONE 'UTC')::date::text AS created_day, p.code,
             (SELECT count(DISTINCT pa.teammate_id) FROM project_assignment pa
               WHERE pa.project_id = p.id AND pa.effective @> ${clock.now}::timestamptz)::int AS members,
             (SELECT count(DISTINCT pa.teammate_id) FROM project_assignment pa
               WHERE pa.project_id = p.id AND pa.effective @> ${clock.now}::timestamptz
                 AND EXISTS (SELECT 1 FROM instance_attestation ia WHERE ia.teammate_id = pa.teammate_id)
                 AND EXISTS (SELECT 1 FROM usage_rollup_daily r WHERE r.teammate_id = pa.teammate_id))::int AS sending,
             EXISTS (SELECT 1 FROM attribution_record ar
                      WHERE ar.project_id = p.id AND ar.project_basis = 'repo-claim') AS repo_tagged,
             f.day::text AS first_day, f.usd AS first_usd
        FROM project p
        LEFT JOIN LATERAL (
          SELECT r.day, round(sum(r.cost_usd), 2)::text AS usd
            FROM usage_rollup_daily r
           WHERE r.project_id = p.id AND r.basis IN ('own-tag', 'before-basis')
             AND r.day = (SELECT min(r2.day) FROM usage_rollup_daily r2
                           WHERE r2.project_id = p.id AND r2.basis IN ('own-tag', 'before-basis'))
           GROUP BY r.day
        ) f ON true
       WHERE p.id = ${projectId}::uuid`)),
  ]
  if (!row) return null

  // why(invariant): the budget in force wins; only without one does the next budget to start count, shown with its start day.
  const budgetRows = [
    ...(await tx.execute<{ amount: string | null; starts: string | null }>(sql`
      SELECT sum(al.budget_usd)::text AS amount, NULL::text AS starts, 1 AS pri
        FROM allocation al
       WHERE al.scope_type = 'project' AND al.scope_id = ${projectId}::uuid
         AND al.teammate_id IS NULL AND al.allocation_kind IN ('baseline', 'top-up')
         AND al.effective @> ${clock.now}::timestamptz
      UNION ALL
      SELECT sum(al.budget_usd)::text, min(lower(al.effective) AT TIME ZONE 'UTC')::date::text, 2
        FROM allocation al
       WHERE al.scope_type = 'project' AND al.scope_id = ${projectId}::uuid
         AND al.teammate_id IS NULL AND al.allocation_kind IN ('baseline', 'top-up')
         AND lower(al.effective) = (
               SELECT min(lower(a2.effective)) FROM allocation a2
                WHERE a2.scope_type = 'project' AND a2.scope_id = ${projectId}::uuid
                  AND a2.teammate_id IS NULL AND a2.allocation_kind IN ('baseline', 'top-up')
                  AND lower(a2.effective) > ${clock.now}::timestamptz)
      ORDER BY pri`)),
  ]
  const budget = budgetRows.find((r) => r.amount !== null) ?? null

  let agentsLinked = 0
  if (agentCostOn()) {
    const [a] = [
      ...(await tx.execute<{ n: number }>(sql`
        SELECT count(DISTINCT l.agent_id)::int AS n FROM agent_project_link l
         WHERE l.project_id = ${projectId}::uuid AND l.from_day <= ${clock.today}::date
           AND (l.to_day IS NULL OR l.to_day >= ${clock.today}::date)`)),
    ]
    agentsLinked = Number(a?.n ?? 0)
  }

  return {
    today: clock.today,
    createdDay: row.created_day,
    budget: budget?.amount ? { amountUsd: budget.amount, startsDay: budget.starts } : null,
    people: { total: Number(row.members), sending: Number(row.sending) },
    agentsLinked,
    repoTagged: row.repo_tagged === true,
    firstUsage: row.first_day && row.first_usd !== null ? { day: row.first_day, usd: row.first_usd } : null,
  }
}

export async function loadGettingStarted(tx: Tx, projectId: string, clock: ServerClock): Promise<GettingStarted | null> {
  // why(perf): the window is known from the creation day alone, so a project past it never runs the four reads.
  const [p] = [
    ...(await tx.execute<{ created_day: string }>(sql`
      SELECT (created_at AT TIME ZONE 'UTC')::date::text AS created_day FROM project WHERE id = ${projectId}::uuid`)),
  ]
  if (!p || projectDay(p.created_day, clock.today) > GETTING_STARTED_DAYS) return null
  const facts = await loadGettingStartedFacts(tx, projectId, clock)
  return facts ? gettingStarted(facts) : null
}
