import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { CLAUDE_FAMILY_TOOLS } from '../../shared/usage/surface'
import { COPILOT_CLI_TOOL } from '../../shared/usage/github-surface'
import { advisoryXactLock, advisoryXactTryLock } from '../db/advisory-lock'
import { parseActualSpendSourceOrgRef } from '../reconciliation/source-org-ref'
import {
  loadGovernanceResolutionContext,
  resolveGithubVerdict,
  resolveAnthropicVerdict,
  type GovernanceResolutionContext,
  type Verdict,
} from './verdict'

type Db = PostgresJsDatabase<typeof schema>
type SqlRunner = Pick<Db, 'execute'>

export const RECOMPUTE_DEFAULT_BATCH = 2000

export const GOVERNANCE_PATCH_BUDGET_MS = 10_000

export interface RecomputeScope {
  providerOrgId?: string
  providerEnterpriseId?: string
  periodMonth?: string
  limit?: number
  order?: 'asc' | 'desc'
  afterDate?: string
  afterId?: string
}

export interface RecomputeResult {
  scanned: number
  updated: number
  hasMore: boolean
  lastDate?: string
  lastId?: string
}

function toolProvider(tool: string): 'anthropic' | 'github' | null {
  if ((CLAUDE_FAMILY_TOOLS as readonly string[]).includes(tool)) return 'anthropic'
  if (tool === COPILOT_CLI_TOOL) return 'github'
  return null
}

interface CandidateRow extends Record<string, unknown> {
  id: string
  teammate_id: string | null
  tool: string
  source: string
  provider_org_id: string | null
  provider_enterprise_id: string | null
  chargeback_exempt: boolean
  governance_verdict_source: string | null
}

interface CandidateKey extends Record<string, unknown> {
  id: string
  date: string
  period_month: string
}

function computeRowVerdict(ctx: GovernanceResolutionContext, row: CandidateRow): Verdict {
  const provider = toolProvider(row.tool)
  let base: Verdict
  if (provider === 'github') {
    const parsed = parseActualSpendSourceOrgRef(row.source)
    base = resolveGithubVerdict(ctx, {
      providerEnterpriseId: row.provider_enterprise_id,
      enterpriseSlug: '',
      licenseOrg: parsed.externalOrgId,
    })
  } else if (provider === 'anthropic') {
    base = resolveAnthropicVerdict(ctx, { providerOrgId: row.provider_org_id })
  } else {
    base = { exempt: true, source: 'unresolved' }
  }
  return base
}

function scopeConds(scope: RecomputeScope): SQL[] {
  const conds: SQL[] = []
  if (scope.providerOrgId) conds.push(sql`a.provider_org_id = ${scope.providerOrgId}::uuid`)
  if (scope.providerEnterpriseId) conds.push(sql`a.provider_enterprise_id = ${scope.providerEnterpriseId}::uuid`)
  if (scope.periodMonth) conds.push(sql`date_trunc('month', a.date)::date = ${scope.periodMonth}::date`)
  return conds
}

export async function recomputeGovernanceVerdicts(
  db: SqlRunner,
  scope: RecomputeScope = {},
): Promise<RecomputeResult> {
  const limit = scope.limit ?? RECOMPUTE_DEFAULT_BATCH
  const desc = scope.order === 'desc'
  const conds = scopeConds(scope)
  if (scope.afterDate && scope.afterId) {
    conds.push(
      desc
        ? sql`(a.date, a.id) < (${scope.afterDate}::date, ${scope.afterId}::uuid)`
        : sql`(a.date, a.id) > (${scope.afterDate}::date, ${scope.afterId}::uuid)`,
    )
  }
  const where = sql.join(conds, sql` AND `)

  const candidates = await db.execute<CandidateKey>(sql`
    SELECT a.id::text AS id, a.date::text AS date,
           date_trunc('month', a.date)::date::text AS period_month
    FROM actual_spend a
    ${conds.length ? sql`WHERE ${where}` : sql``}
    ${desc ? sql`ORDER BY a.date DESC, a.id DESC` : sql`ORDER BY a.date, a.id`}
    LIMIT ${limit}
  `)
  if (candidates.length === 0) return { scanned: 0, updated: 0, hasMore: false }

  const periods = [...new Set(candidates.map((r) => r.period_month))].sort()
  for (const period of periods) {
    await db.execute(advisoryXactLock('reportingSnapshot', period))
  }

  const candidateIds = sql.join(candidates.map((r) => sql`${r.id}::uuid`), sql`, `)
  const rows = await db.execute<CandidateRow>(sql`
    SELECT a.id::text AS id, a.teammate_id::text AS teammate_id, a.tool, a.source,
           a.provider_org_id::text AS provider_org_id, a.provider_enterprise_id::text AS provider_enterprise_id,
           a.chargeback_exempt, a.governance_verdict_source
    FROM actual_spend a
    WHERE a.id IN (${candidateIds})
    ORDER BY a.date, a.id
  `)

  const changes: { id: string; exempt: boolean; source: string }[] = []
  if (rows.length > 0) {
    const ctx = await loadGovernanceResolutionContext(db)
    for (const row of rows) {
      const verdict = computeRowVerdict(ctx, row)
      if (verdict.exempt !== row.chargeback_exempt || verdict.source !== row.governance_verdict_source) {
        changes.push({ id: row.id, exempt: verdict.exempt, source: verdict.source })
      }
    }
  }

  if (changes.length > 0) {
    const values = sql.join(
      changes.map((c) => sql`(${c.id}::uuid, ${c.exempt}, ${c.source})`),
      sql`, `,
    )
    await db.execute(sql`
      UPDATE actual_spend a
      SET chargeback_exempt = v.exempt,
          governance_verdict_source = v.source
      FROM (VALUES ${values}) AS v(id, exempt, source)
      WHERE a.id = v.id
    `)
  }

  const last = candidates[candidates.length - 1]!
  return {
    scanned: candidates.length,
    updated: changes.length,
    hasMore: candidates.length === limit,
    lastDate: last.date,
    lastId: last.id,
  }
}

// why(perf): up-front try-locks; a busy month skips the in-request recompute so an admin request never waits on a worker batch.
export async function recomputeScopeNewestFirst(
  db: SqlRunner,
  scope: Pick<RecomputeScope, 'providerOrgId' | 'providerEnterpriseId'>,
  opts: { budgetMs?: number; batchSize?: number } = {},
): Promise<{ complete: boolean }> {
  const budgetMs = opts.budgetMs ?? GOVERNANCE_PATCH_BUDGET_MS
  const limit = opts.batchSize ?? RECOMPUTE_DEFAULT_BATCH
  const deadline = Date.now() + budgetMs

  const conds = scopeConds(scope)
  const periods = await db.execute<{ period_month: string }>(sql`
    SELECT DISTINCT date_trunc('month', a.date)::date::text AS period_month
    FROM actual_spend a
    ${conds.length ? sql`WHERE ${sql.join(conds, sql` AND `)}` : sql``}
    ORDER BY period_month
  `)
  for (const p of periods) {
    const [got] = await db.execute<{ locked: boolean }>(advisoryXactTryLock('reportingSnapshot', p.period_month))
    if (!got?.locked) return { complete: false }
  }

  let afterDate: string | undefined
  let afterId: string | undefined
  for (;;) {
    const r = await recomputeGovernanceVerdicts(db, { ...scope, order: 'desc', limit, afterDate, afterId })
    if (!r.hasMore) return { complete: true }
    afterDate = r.lastDate
    afterId = r.lastId
    if (Date.now() >= deadline) {
      const left = await db.execute<{ one: number }>(sql`
        SELECT 1 AS one FROM actual_spend a
        WHERE ${sql.join([...conds, sql`(a.date, a.id) < (${afterDate}::date, ${afterId}::uuid)`], sql` AND `)}
        LIMIT 1
      `)
      return { complete: left.length === 0 }
    }
  }
}
