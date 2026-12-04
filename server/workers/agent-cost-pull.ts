import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { agentCostConfig } from '../agent-cost/config'
import { pullAgentCost, type AgentCostOutcome, type AgentCostPullOptions } from '../agent-cost/pull'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const AGENT_COST_PULL_BUDGET_MS = 150_000

export interface AgentCostPullResult {
  skipped?: 'off' | 'waiting-retry-after'
  outcome?: AgentCostOutcome
  detail?: string | null
  monthsFound?: number
  monthsRead?: number
  monthsUnchanged?: number
  agentsWritten?: number
  dayRows?: number
  rowsRead?: number
  malformedRows?: number
  duplicateScopeRows?: number
  deliveredThrough?: string | null
  stoppedBy?: 'deadline' | 'throttled'
}

export interface AgentCostWorkerOptions extends Pick<AgentCostPullOptions, 'tokenProvider' | 'reader'> {
  now?: () => number
  budgetMs?: number
  env?: NodeJS.ProcessEnv
}

export async function runAgentCostPull(db: Db, opts: AgentCostWorkerOptions = {}): Promise<AgentCostPullResult> {
  const config = agentCostConfig(opts.env)
  if (!config) return { skipped: 'off' }
  const now = opts.now ?? Date.now
  const [wait] = [
    ...(await db.execute<{ until: string }>(sql`
      SELECT retry_after::text AS until FROM agent_cost_read_status WHERE id = 1 AND retry_after > now()`)),
  ]
  if (wait?.until) return { skipped: 'waiting-retry-after' }
  const pulled = await pullAgentCost(db, config, {
    now,
    deadline: now() + (opts.budgetMs ?? AGENT_COST_PULL_BUDGET_MS),
    tokenProvider: opts.tokenProvider,
    reader: opts.reader,
  })
  delete pulled.retryAfterMs
  return pulled
}
