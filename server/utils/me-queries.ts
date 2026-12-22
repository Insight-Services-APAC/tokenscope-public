import { CODEX_TOOL, type CodexProviderRemainder } from '../../shared/usage/openai-surface'
import { codexCreditEstimate, codexEstimatedUsd, codexMissingRate, codexNativeUsd, codexPricing } from '../usage/codex-pricing'
import { sql } from 'drizzle-orm'
import { ACTIVITY_LABEL_MAX, PROJECT_NAME_MAX, cleanDisplayText } from '../../shared/schemas/display-text'
import { settledArm, splitBounds, type RollupGate } from '../usage/rollup-gate'
import { liveRows } from '../usage/me-live-copy'
import { sessionRowsSql } from '../usage/session-rows'
import { frozenRemainderSql, unplacedMoneyShareSql } from '../usage/ladder'
import { assignedOnlySql } from '../usage/assigned-only'
import { timePhase } from '../observability/request-timing'
import {
  ACTUAL_SPEND_PULL_REACH_DAYS,
  GITHUB_USAGE_PULL_REACH_DAYS,
  githubUsageSourceSql,
} from '../usage/source-observation'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { activeProjectPredicate, endedProjectExpr } from '../db/project-predicates'
import { oauthScopeLabel } from '../../shared/oauth-scopes'
import {
  NON_CODE_CLAUDE_TOOLS,
  toolLabel,
  type NonCodeClaudeTool,
} from '../../shared/usage/surface'
import { monthToDateWindow, monthStartIso as monthStartIsoFor } from './period'
import { activityDisplayLabel } from './activity-vocabulary'
import { baseAllowanceUsd } from './base-allowance'
import { M365_TOOL, m365RowVisibleSql, hasAmountSql } from '../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../m365/sessions'
import { rollupLive, liveOf } from '../usage/m365-lane'
import { notQuarantinedSql } from '../usage/session-economics'
import { personalBudgetShare, type BudgetShare } from '../projects/personal-share'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const ACTIVE_NOW_WINDOW_MINUTES = 30

interface BucketRow extends Record<string, unknown> {
  project_code: string
  display_name: string
  cost_usd: string
  tokens: string
  allocation_total_usd: string | null
  budget_share: BudgetShare
  allocation_mode: string
  is_active_now: boolean
  source: 'assigned' | 'contributed' | 'both'
  ended: boolean
  tools: string[] | null
  assigned_only: boolean
}

export interface UsageBucket {
  project_code: string
  display_name: string
  cost_usd: string
  tokens: number
  allocation_total_usd: string
  budget_share?: BudgetShare
  allocation_mode?: string
  is_active_now: boolean
  source: 'assigned' | 'contributed' | 'both'
  ended: boolean
  tools: string[]
  assigned_only?: true
}

export interface TaggedSpend {
  activity: string
  cost_usd: string
  tokens: number
  sessions: number
  tools: string[]
}

export interface UnallocatedSummary {
  total_cost_usd: string
  total_tokens: number
  tagged_cost_usd: string
  untagged_cost_usd: string
  needs_tagging_count: number
  needs_tagging_sessions: number
  needs_tagging_days: number
  dismissed_cost_usd: string
  dismissed_count: number
  untaggable_cost_usd: string
  untaggable_count: number
  frozen_cost_usd?: string
  frozen_count?: number
  soft_cap_usd: string
  over_soft_cap: boolean
}

export interface SurfaceDaySpend {
  day: string
  usd: string
}

export interface SurfaceSpend {
  tool: NonCodeClaudeTool
  label: string
  mtd_usd: string
  days: SurfaceDaySpend[]
}

export interface UsageSummary {
  codex?: NonNullable<ReturnType<typeof localCodexUsageOf>>
  codex_provider?: CodexProviderRemainder
  month_to_date: string
  total_cost_usd: string
  assigned_cost_usd?: string
  total_tokens: number
  total_allocation_usd: string
  quota_is_guide: boolean
  base_allowance_usd: string
  total_quota_usd: string
  buckets: UsageBucket[]
  unallocated: UnallocatedSummary
  tagged_spend: TaggedSpend[]
  surfaces: SurfaceSpend[]
  freshness_minutes_ago: number
  note: string
}

interface UsageFreshnessRow extends Record<string, unknown> {
  last_event_at: string | null
  codex_tokens: string | null
  codex_usd: string | null
  codex_estimated: boolean | null
  codex_missing: boolean | null
  codex_native_usd: boolean | null
  codex_estimated_usd: boolean | null
  codex_credits: string | null
  provider_tokens: string | null
  provider_usd: string | null
  provider_credits: string | null
}

type UsageWindow = { startIso: string; endIso: string }

function localCodexUsageOf(row: UsageFreshnessRow | undefined) {
  if (!row || row.codex_tokens === null) return null
  const pricing = codexPricing(
    row.codex_estimated === true, row.codex_missing === true,
    row.codex_native_usd === true, row.codex_estimated_usd === true,
  )
  const attributedUsd = pricing && pricing !== 'rate-unavailable' ? Number(row.codex_usd).toFixed(2) : null
  return {
    source: 'otel-observed' as const,
    reconciliation: 'pending' as const,
    pricing,
    tokens: Number(row.codex_tokens),
    estimated_usd: !row.codex_native_usd && (row.codex_estimated || row.codex_estimated_usd) ? attributedUsd : null,
    attributed_usd: attributedUsd,
    openai_credit_estimate: row.codex_credits,
  }
}

function codexProviderRemainderOf(row: UsageFreshnessRow | undefined): CodexProviderRemainder | null {
  if (!row || (row.provider_usd === null && row.provider_credits === null && row.provider_tokens === null)) {
    return null
  }
  return {
    source: 'api-reconciled',
    cost_usd: row.provider_usd,
    credits: row.provider_credits,
    tokens: row.provider_tokens === null ? null : Number(row.provider_tokens),
  }
}

function readUsageFreshness(tx: Tx, teammateId: string, window: UsageWindow) {
  const lastDayInclusive = new Date(Date.parse(window.endIso) - 1).toISOString().slice(0, 10)
  return tx.execute<UsageFreshnessRow>(sql`
    SELECT (
      SELECT MAX(ts_event)::text FROM attribution_record WHERE teammate_id = ${teammateId}::uuid
    ) AS last_event_at, local.*, provider.*
    FROM (
      SELECT SUM(ar.tokens)::text AS codex_tokens, SUM(ar.cost_usd)::text AS codex_usd,
             bool_or(ar.rate_card_id IS NOT NULL) AS codex_estimated,
             bool_or(${codexMissingRate}) AS codex_missing,
             bool_or(${codexNativeUsd}) AS codex_native_usd,
             bool_or(${codexEstimatedUsd}) AS codex_estimated_usd,
             ${codexCreditEstimate} AS codex_credits
        FROM instance_attestation i
       -- why(perf): keep the ledger read parameterised by Codex instance so Postgres can use attribution_record_instance_ts.
       CROSS JOIN LATERAL (
         SELECT a.tokens, a.cost_usd, a.rate_card_id, a.metadata
           FROM attribution_record a
          WHERE a.instance_id = i.instance_id AND a.teammate_id = ${teammateId}::uuid AND a.tool = 'codex'
            AND a.ts_event >= ${window.startIso}::timestamptz AND a.ts_event < ${window.endIso}::timestamptz
            AND ${notQuarantinedSql(teammateId, sql`COALESCE(a.claude_session_id, a.instance_id::text)`)}
          OFFSET 0
       ) ar
       WHERE i.teammate_id = ${teammateId}::uuid AND i.tool = 'codex'
    ) local
    CROSS JOIN (
      SELECT SUM(NULLIF(tokens, 0))::text AS provider_tokens,
             SUM(NULLIF(cost_usd, 0))::text AS provider_usd,
             SUM(NULLIF(credits, 0))::text AS provider_credits
        FROM unaccounted_usage
       WHERE teammate_id = ${teammateId}::uuid AND tool = ${CODEX_TOOL} AND source = 'api-reconciled'
         AND day >= ${window.startIso.slice(0, 10)}::date AND day <= ${lastDayInclusive}::date
         AND (tokens > 0 OR cost_usd <> 0 OR credits <> 0)
    ) provider`)
}

export async function getMyUsage(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
  gateIn: RollupGate | null | PromiseLike<RollupGate | null> = null,
  codexWindow?: UsageWindow,
): Promise<UsageSummary> {
  const monthStartIso = monthStartIsoFor(now)
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  const monthEndIso = monthEnd.toISOString()
  const nowIso = now.toISOString()
  const spendEndIso = monthToDateWindow(now).endIso

  async function readBuckets() {
    const gate = await gateIn
    const activeCutoff = new Date(now.getTime() - ACTIVE_NOW_WINDOW_MINUTES * 60_000).toISOString()

    const gb = gate ? splitBounds(gate, { startIso: monthStartIso, endIso: spendEndIso }) : null
    const projectUsageSource = gate && gb
      ? sql`
          ${settledArm(gb, sql`SELECT r.project_id, r.cost_usd, r.tokens, r.tool
            FROM ${rollupLive} r
           WHERE r.teammate_id = ${teammateId}::uuid
             AND r.day >= ${gb.rollupFrom}::date
             AND r.day <= ${gb.rollupTo}::date`)}
          SELECT u.project_id, u.cost_usd, u.tokens, u.tool
            FROM ${liveRows(gate, teammateId, gb.liveFrom, spendEndIso)} u
           WHERE u.teammate_id = ${teammateId}::uuid
             AND u.ts_event >= ${gb.liveFrom}::timestamptz
             AND u.ts_event <  ${spendEndIso}::timestamptz`
      : sql`
          SELECT u.project_id, u.cost_usd, u.tokens, u.tool
            FROM ${liveOf('v_resolved_usage')} u
           WHERE u.teammate_id = ${teammateId}::uuid
             AND u.ts_event >= ${monthStartIso}::timestamptz
             AND u.ts_event <  ${spendEndIso}::timestamptz`

    const rows = await timePhase('mu-buckets', () => tx.execute<BucketRow>(
      sql`
        WITH
        -- why(perf): one scan of the seam feeds both the contributor lane and the money
        project_usage AS (
          SELECT p2.project_id,
                 SUM(p2.cost_usd) AS cost_usd,
                 SUM(p2.tokens)   AS tokens,
                 array_agg(DISTINCT p2.tool ORDER BY p2.tool) AS tools
            FROM (${projectUsageSource}) p2
           WHERE p2.project_id IS NOT NULL
           GROUP BY p2.project_id
        ),
        user_project AS (
          SELECT pa.project_id, TRUE AS is_assigned, FALSE AS is_contributor
            FROM project_assignment pa
            JOIN project p ON p.id = pa.project_id
           WHERE pa.teammate_id = ${teammateId}::uuid
             AND pa.effective && tstzrange(${monthStartIso}::timestamptz, ${monthEndIso}::timestamptz, '[)')
             AND ${activeProjectPredicate('p')}
          UNION ALL
          SELECT pu.project_id, FALSE AS is_assigned, TRUE AS is_contributor
            FROM project_usage pu
        ),
        candidate AS (
          SELECT project_id,
                 bool_or(is_assigned)    AS is_assigned,
                 bool_or(is_contributor) AS is_contributor
            FROM user_project
           GROUP BY project_id
        )
        SELECT
          p.code AS project_code,
          p.display_name AS display_name,
          COALESCE(pu.cost_usd, 0)::text AS cost_usd,
          COALESCE(pu.tokens, 0)::text AS tokens,
          bs.usd::text AS allocation_total_usd,
          bs.basis AS budget_share,
          p.allocation_mode AS allocation_mode,
          EXISTS (
            SELECT 1
              FROM attribution_record arn
             WHERE arn.teammate_id = ${teammateId}::uuid
               AND arn.project_id = p.id
               AND arn.ts_event >= ${activeCutoff}::timestamptz
               AND NOT EXISTS (
                 SELECT 1 FROM session_quarantine sq
                 WHERE sq.teammate_id = arn.teammate_id AND sq.conversation_id = COALESCE(arn.claude_session_id, arn.instance_id::text)
                   AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')
          ) AS is_active_now,
          CASE
            WHEN c.is_assigned AND c.is_contributor THEN 'both'
            WHEN c.is_assigned THEN 'assigned'
            ELSE 'contributed'
          END AS source,
          ${endedProjectExpr('p')} AS ended,
          ${assignedOnlySql(teammateId, sql`p.id`)} AS assigned_only,
          COALESCE(pu.tools, ARRAY[]::text[]) AS tools
        FROM project p
        JOIN candidate c ON c.project_id = p.id
        LEFT JOIN project_usage pu ON pu.project_id = p.id
        CROSS JOIN LATERAL (${personalBudgetShare({ projectId: sql`p.id`, teammateId, nowIso, monthStartIso, monthEndIso })}) bs
        ORDER BY p.code
      `,
    ))
    return rows
  }

  const baseAllowance = await baseAllowanceUsd(tx)

  const mtdWindow = { startIso: monthStartIso, endIso: spendEndIso }
  const [rows, freshRows, { unallocated, tagged_spend }, surfaces] = await Promise.all([
    readBuckets(),
    timePhase('mu-fresh', () => readUsageFreshness(tx, teammateId, codexWindow ?? mtdWindow)),
    timePhase('mu-unallocated', async () =>
      getUnallocatedSummary(tx, teammateId, monthStartIso, baseAllowance, spendEndIso, await gateIn),
    ),
    timePhase('mu-surfaces', () => getMySurfaceSpend(tx, teammateId, monthStartIso, monthEndIso)),
  ])

  let totalCost = 0
  let totalTokens = BigInt(0)
  let totalAllocation = 0
  let assignedCost = 0
  let quotaIsGuide = false
  for (const r of rows) {
    totalCost += Number(r.cost_usd)
    totalTokens += BigInt(r.tokens)
    if (r.assigned_only === true) assignedCost += Number(r.cost_usd)
    else {
      totalAllocation += Number(r.allocation_total_usd ?? 0)
      if (r.budget_share === 'even' || r.budget_share === 'unset') quotaIsGuide = true
    }
  }

  const lastEventAt = [...freshRows][0]?.last_event_at ?? null
  const lastEventMs = lastEventAt === null ? null : new Date(lastEventAt).getTime()
  const totalQuotaUsd = baseAllowance + totalAllocation
  const freshnessMinutesAgo =
    lastEventMs === null ? 0 : Math.max(0, Math.round((now.getTime() - lastEventMs) / 60_000))

  const codex = localCodexUsageOf(freshRows[0])
  const codexProvider = codexProviderRemainderOf(freshRows[0])
  return {
    ...(codex ? { codex } : {}),
    ...(codexProvider ? { codex_provider: codexProvider } : {}),
    month_to_date: monthStartIso.slice(0, 7),
    total_cost_usd: totalCost.toFixed(2),
    ...(assignedCost > 0 ? { assigned_cost_usd: assignedCost.toFixed(2) } : {}),
    total_tokens: Number(totalTokens),
    total_allocation_usd: totalAllocation.toFixed(2),
    quota_is_guide: quotaIsGuide,
    base_allowance_usd: baseAllowance.toFixed(2),
    total_quota_usd: totalQuotaUsd.toFixed(2),
    buckets: [...rows].map((r) => ({
      project_code: r.project_code,
      display_name: r.display_name == null ? r.display_name : cleanDisplayText(r.display_name, PROJECT_NAME_MAX),
      cost_usd: Number(r.cost_usd).toFixed(2),
      tokens: Number(r.tokens),
      allocation_total_usd: r.assigned_only === true ? '0.00' : Number(r.allocation_total_usd ?? 0).toFixed(2),
      ...(r.assigned_only === true ? {} : { budget_share: r.budget_share, allocation_mode: r.allocation_mode }),
      is_active_now: r.is_active_now,
      source: r.source,
      ended: r.ended,
      tools: Array.isArray(r.tools) ? r.tools : [],
      ...(r.assigned_only === true ? { assigned_only: true as const } : {}),
    })),
    unallocated,
    tagged_spend,
    surfaces,
    freshness_minutes_ago: freshnessMinutesAgo,
    note:
      [...rows].length === 0
        ? 'No project assignments yet — ask your admin to assign you.'
        : 'Updated from attribution_record (Epic 6 OTel read path).',
  }
}


export async function getUnallocatedSummary(
  tx: Tx,
  teammateId: string,
  monthStartIso: string,
  baseAllowance: number,
  spendEndIso: string,
  gate: RollupGate | null = null,
): Promise<{ unallocated: UnallocatedSummary; tagged_spend: TaggedSpend[] }> {
  const lastDayInclusive = new Date(Date.parse(spendEndIso) - 1).toISOString().slice(0, 10)
  const unallocRows = await tx.execute<{
    activity: string | null
    kind: 'session' | 'day' | 'provider'
    dismissed: boolean
    frozen: boolean
    cost_usd: string
    tokens: string
    sessions: string
    tools: string[] | null
  }>(
    sql`
      WITH conv AS (
        SELECT sr.conv,
               MAX(sr.activity) AS activity,
               MAX(sr.tool)     AS tool,
               SUM(sr.cost_usd * un.share) AS cost,
               SUM(floor(sr.tokens * un.share))::bigint AS tokens,
               fz.frozen,
               (sr.project_basis IS NOT DISTINCT FROM 'person-none') AS answered
          FROM (${sessionRowsSql({ teammateId, window: { startIso: monthStartIso, endIso: spendEndIso }, gate, untaggedOnly: true })}) sr
         CROSS JOIN LATERAL (
           SELECT ${unplacedMoneyShareSql(sql`sr.teammate_id`, sql`sr.tool`, sql`sr.day`, sql`sr.project_basis`)} AS share
         ) un
         CROSS JOIN LATERAL (
           SELECT ${frozenRemainderSql(sql`sr.teammate_id`, sql`sr.tool`, sql`sr.day`, sql`un.share`)} AS frozen
         ) fz
         WHERE un.share > 0
           AND NOT EXISTS (
             SELECT 1 FROM session_quarantine sq
             WHERE sq.teammate_id = ${teammateId}::uuid AND sq.conversation_id = sr.conv
               AND sq.resolved_at IS NULL AND sq.reason = 'api-uncorroborated')
         GROUP BY sr.conv, fz.frozen,
                  (sr.project_basis IS NOT DISTINCT FROM 'person-none')
      ),
      unalloc AS (
        SELECT c.conv, c.activity, c.tool, c.cost, c.tokens,
               'session'::text AS kind,
               c.frozen,
               (c.answered OR EXISTS (
                 SELECT 1 FROM session_assignment sa
                  WHERE sa.teammate_id = ${teammateId}::uuid
                    AND sa.claude_session_id = c.conv
                    AND sa.dismissed_at IS NOT NULL
               )) AS dismissed
          FROM conv c
        UNION ALL
        SELECT 'unaccounted:' || uu.id::text AS conv,
               uu.activity,
               uu.tool,
               uu.cost_usd * un.share AS cost,
               floor(uu.tokens * un.share)::bigint AS tokens,
               'day'::text AS kind,
               ${frozenRemainderSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`, sql`un.share`)} AS frozen,
               (uu.dismissed_at IS NOT NULL
                OR uu.project_basis IS NOT DISTINCT FROM 'person-none') AS dismissed
          FROM unaccounted_usage uu
         CROSS JOIN LATERAL (
           SELECT ${unplacedMoneyShareSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`, sql`uu.project_basis`)} AS share
         ) un
         WHERE uu.teammate_id = ${teammateId}::uuid
           AND uu.project_id IS NULL
           AND un.share > 0
           AND ${hasAmountSql(sql`uu`)}
           AND ${m365RowVisibleSql(sql`uu.tool`)}
           AND uu.day >= ${monthStartIso}::date
           AND uu.day <= ${lastDayInclusive}::date
        UNION ALL
        SELECT 'm365:' || ms.id::text AS conv,
               ms.activity,
               ${M365_TOOL}::text AS tool,
               ${m365SessionCostSql(sql`ms`)} * un.share AS cost,
               0::bigint AS tokens,
               'session'::text AS kind,
               ${frozenRemainderSql(sql`ms.teammate_id`, sql`${M365_TOOL}::text`, sql`ms.day`, sql`un.share`)} AS frozen,
               (ms.dismissed_at IS NOT NULL
                OR ms.project_basis IS NOT DISTINCT FROM 'person-none') AS dismissed
          FROM m365_session ms
         CROSS JOIN LATERAL (
           SELECT ${unplacedMoneyShareSql(sql`ms.teammate_id`, sql`${M365_TOOL}::text`, sql`ms.day`, sql`ms.project_basis`)} AS share
         ) un
         WHERE ms.teammate_id = ${teammateId}::uuid
           AND ms.project_id IS NULL
           AND un.share > 0
           AND ${m365SessionUsableSql(sql`ms`)}
           AND ms.day >= ${monthStartIso}::date
           AND ms.day <= ${lastDayInclusive}::date
        UNION ALL
        SELECT 'provider:' || u.tool || ':' || u.ts_event::date::text AS conv,
               NULL::text AS activity,
               u.tool,
               SUM(u.cost_usd) AS cost,
               SUM(u.tokens)   AS tokens,
               'provider'::text AS kind,
               FALSE AS frozen,
               FALSE AS dismissed
          FROM ${liveOf('v_resolved_usage')} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND u.project_id IS NULL
           AND u.usage_provenance = 'provider-usage'
           AND u.ts_event >= ${monthStartIso}::timestamptz
           AND u.ts_event <  ${spendEndIso}::timestamptz
         GROUP BY u.tool, u.ts_event::date
        HAVING SUM(u.cost_usd) > 0
      )
      SELECT activity,
             kind,
             dismissed,
             frozen,
             SUM(cost)::text   AS cost_usd,
             SUM(tokens)::text AS tokens,
             COUNT(DISTINCT conv)::text AS sessions,
             array_remove(array_agg(DISTINCT tool ORDER BY tool), NULL) AS tools
        FROM unalloc
       GROUP BY activity, kind, dismissed, frozen
    `,
  )

  let unallocCost = 0
  let unallocTokens = BigInt(0)
  let taggedCost = 0
  let untaggedCost = 0
  let dismissedCost = 0
  let untaggableCost = 0
  let untaggableCount = 0
  let frozenCost = 0
  let frozenCount = 0
  let needsTaggingSessions = 0
  let needsTaggingDays = 0
  let dismissedCount = 0
  const byActivity = new Map<
    string,
    { cost: number; tokens: bigint; sessions: number; tools: Set<string> }
  >()
  for (const r of unallocRows) {
    const cost = Number(r.cost_usd)
    const items = Number(r.sessions)
    unallocCost += cost
    unallocTokens += BigInt(r.tokens)
    if (r.kind === 'provider') {
      untaggableCost += cost
      untaggableCount += items
      continue
    }
    if (r.frozen) {
      frozenCost += cost
      frozenCount += items
      continue
    }
    if (r.activity === null || r.activity === '') {
      if (r.dismissed) {
        dismissedCost += cost
        dismissedCount += items
      } else {
        untaggedCost += cost
        if (r.kind === 'day') needsTaggingDays += items
        else needsTaggingSessions += items
      }
    } else {
      taggedCost += cost
      const label = cleanDisplayText(r.activity, ACTIVITY_LABEL_MAX) || '(unlabelled)'
      const acc = byActivity.get(label) ?? { cost: 0, tokens: BigInt(0), sessions: 0, tools: new Set<string>() }
      acc.cost += cost
      acc.tokens += BigInt(r.tokens)
      acc.sessions += items
      for (const t of Array.isArray(r.tools) ? r.tools : []) acc.tools.add(t)
      byActivity.set(label, acc)
    }
  }
  const taggedSpend: TaggedSpend[] = [...byActivity.entries()]
    .map(([activity, a]) => ({
      activity,
      cost_usd: a.cost.toFixed(2),
      tokens: Number(a.tokens),
      sessions: a.sessions,
      tools: [...a.tools].sort(),
    }))
    .sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd))

  return {
    unallocated: {
      total_cost_usd: unallocCost.toFixed(2),
      total_tokens: Number(unallocTokens),
      tagged_cost_usd: taggedCost.toFixed(2),
      untagged_cost_usd: untaggedCost.toFixed(2),
      needs_tagging_count: needsTaggingSessions + needsTaggingDays,
      needs_tagging_sessions: needsTaggingSessions,
      needs_tagging_days: needsTaggingDays,
      dismissed_cost_usd: dismissedCost.toFixed(2),
      dismissed_count: dismissedCount,
      untaggable_cost_usd: untaggableCost.toFixed(2),
      untaggable_count: untaggableCount,
      ...(frozenCount > 0 ? { frozen_cost_usd: frozenCost.toFixed(2), frozen_count: frozenCount } : {}),
      soft_cap_usd: baseAllowance.toFixed(2),
      over_soft_cap: unallocCost >= baseAllowance,
    },
    tagged_spend: taggedSpend,
  }
}

export async function getMySurfaceSpend(
  tx: Tx,
  teammateId: string,
  monthStartIso: string,
  monthEndIso: string,
): Promise<SurfaceSpend[]> {
  const laneList = sql.join(
    NON_CODE_CLAUDE_TOOLS.map((t) => sql`${t}`),
    sql.raw(', '),
  )
  const rows = await tx.execute<{ tool: string; day: string; usd: string }>(sql`
    SELECT a.tool, a.date::text AS day, SUM(a.cost_usd)::text AS usd
      FROM actual_spend a
     WHERE a.teammate_id = ${teammateId}::uuid
       AND a.date >= ${monthStartIso.slice(0, 10)}::date
       AND a.date <  ${monthEndIso.slice(0, 10)}::date
       AND a.tool IN (${laneList})
     GROUP BY a.tool, a.date
     ORDER BY a.tool, a.date
  `)
  const byTool = new Map<string, SurfaceDaySpend[]>()
  for (const r of rows) {
    const days = byTool.get(r.tool) ?? []
    days.push({ day: r.day, usd: Number(r.usd).toFixed(2) })
    byTool.set(r.tool, days)
  }
  const out: SurfaceSpend[] = []
  for (const tool of NON_CODE_CLAUDE_TOOLS) {
    const days = byTool.get(tool)
    if (!days) continue
    const mtd = days.reduce((acc, d) => acc + Number(d.usd), 0)
    if (mtd <= 0) continue
    out.push({ tool, label: toolLabel(tool), mtd_usd: mtd.toFixed(2), days })
  }
  return out
}

export async function getMyProviderTruthMtd(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
): Promise<string> {
  const monthStart = monthStartIsoFor(now).slice(0, 10)
  const today = new Date(now.getTime()).toISOString().slice(0, 10)
  const rows = await tx.execute<{ usd: string }>(sql`
    SELECT COALESCE((
      SELECT SUM(usage_usd) FROM v_teammate_usage_daily
      WHERE teammate_id = ${teammateId}::uuid
        AND day >= ${monthStart}::date
        AND day <= ${today}::date
    ), 0)::text AS usd
  `)
  return Number([...rows][0]?.usd ?? 0).toFixed(2)
}

export async function getMyProviderFeedFreshness(
  tx: Tx,
  teammateId: string,
): Promise<number | null> {
  const rows = await tx.execute<{ minutes: string | null }>(sql`
    SELECT FLOOR(EXTRACT(EPOCH FROM (now() - LEAST(
      (SELECT MAX(GREATEST(a.pulled_at, COALESCE(o.observed_at, a.pulled_at)))
         FROM actual_spend a
         LEFT JOIN provider_source_observation o
           ON o.kind = 'pull' AND o.source = a.source
          AND a.date >= (now() AT TIME ZONE 'UTC')::date - ${ACTUAL_SPEND_PULL_REACH_DAYS}::int
        WHERE a.teammate_id = ${teammateId}::uuid),
      (SELECT MAX(GREATEST(r.computed_at, COALESCE(o.observed_at, r.computed_at)))
         FROM reconciliation_record r
         LEFT JOIN provider_source_observation o
           ON o.kind = 'pull' AND o.source = ${githubUsageSourceSql(sql`r.enterprise_ref`)}
          AND r.period_date >= (now() AT TIME ZONE 'UTC')::date - ${GITHUB_USAGE_PULL_REACH_DAYS}::int
        WHERE r.teammate_id = ${teammateId}::uuid AND r.provider = 'github')
    ))) / 60)::text AS minutes
  `)
  const m = [...rows][0]?.minutes
  return m == null ? null : Math.max(0, Number(m))
}

export interface MyProject extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
}

export async function getMyProjects(tx: Tx, teammateId: string): Promise<MyProject[]> {
  const rows = await tx.execute<MyProject>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.type
    FROM project p
    JOIN project_assignment pa ON pa.project_id = p.id
    WHERE pa.teammate_id = ${teammateId}::uuid AND pa.effective @> now()
      AND ${activeProjectPredicate('p')}
    ORDER BY p.code
  `)
  return [...rows].map((r) => ({ ...r, display_name: cleanDisplayText(r.display_name, PROJECT_NAME_MAX) }))
}

export interface ResolvedRepoProject extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
}

export async function resolveRepoProject(
  tx: Tx,
  teammateId: string,
  ref: { code?: string; codeHash?: string },
): Promise<ResolvedRepoProject | null> {
  if (!ref.codeHash && !ref.code) return null
  const matchPredicate = ref.codeHash
    ? sql`p.code_hash = ${ref.codeHash}`
    : sql`p.code = ${ref.code}`

  const rows = await tx.execute<ResolvedRepoProject>(sql`
    SELECT p.id::text AS id, p.code, p.display_name, p.type
    FROM project p
    JOIN project_assignment pa ON pa.project_id = p.id
    WHERE pa.teammate_id = ${teammateId}::uuid AND pa.effective @> now()
      AND ${matchPredicate}
      AND ${activeProjectPredicate('p')}
    LIMIT 1
  `)
  const row = [...rows][0]
  return row ? { ...row, display_name: cleanDisplayText(row.display_name, PROJECT_NAME_MAX) } : null
}

export interface ActivityType {
  label: string
  is_standard: boolean
  is_mine: boolean
}

// why(security): the region is named in the SQL because RLS does not execute for the app connection.
function activeActivityRows(tx: Tx, regionId: string) {
  return tx.execute<{ label: string; is_standard: boolean }>(sql`
    SELECT label, is_standard
      FROM activity_type
     WHERE is_active = TRUE
       AND (region_id IS NULL OR region_id = ${regionId}::uuid)
     ORDER BY sort_order, lower(label)
  `)
}

export async function listRegionActivityLabels(tx: Tx, regionId: string): Promise<string[]> {
  const seen = new Set<string>()
  const out: string[] = []
  for (const r of await activeActivityRows(tx, regionId)) {
    const display = cleanDisplayText(activityDisplayLabel(r.label), ACTIVITY_LABEL_MAX)
    if (!display || seen.has(display.toLowerCase())) continue
    seen.add(display.toLowerCase())
    out.push(display)
  }
  return out
}

export async function getActivityTypes(
  tx: Tx,
  regionId: string,
  teammateId: string,
): Promise<ActivityType[]> {
  // why(perf): the reads are issued together on one tx connection, where postgres-js pipelines them
  const [mineRows, stdRows] = await Promise.all([
    tx.execute<{ label: string }>(sql`
    SELECT activity AS label
      FROM session_assignment
     WHERE teammate_id = ${teammateId}::uuid
       AND activity IS NOT NULL
       AND btrim(activity) <> ''
     GROUP BY activity
     ORDER BY COUNT(*) DESC, lower(activity)
  `),
    activeActivityRows(tx, regionId),
  ])
  const stdByLower = new Map([...stdRows].map((r) => [r.label.toLowerCase(), r]))

  const seen = new Set<string>()
  const out: ActivityType[] = []
  for (const raw of mineRows) {
    const r = { label: cleanDisplayText(raw.label, ACTIVITY_LABEL_MAX) }
    if (!r.label) continue
    const key = r.label.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ label: r.label, is_standard: stdByLower.has(key), is_mine: true })
  }
  for (const r of stdRows) {
    const display = cleanDisplayText(activityDisplayLabel(r.label), ACTIVITY_LABEL_MAX)
    if (!display) continue
    const key = display.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ label: display, is_standard: r.is_standard, is_mine: false })
  }
  return out
}

export interface QuarantinedSession extends Record<string, unknown> {
  session_id: string
  instance_id: string
  cost_usd: string
  tokens: number
  session_ts_start: string
  session_ts_end: string
  last_bearer_at: string | null
  reason: string
  detected_at: string
}

export async function getMyQuarantinedSpend(
  tx: Tx,
  teammateId: string,
): Promise<QuarantinedSession[]> {
  const rows = await tx.execute<QuarantinedSession>(sql`
    SELECT
      sq.conversation_id                       AS session_id,
      sq.instance_id::text                     AS instance_id,
      sq.cost_usd::text                        AS cost_usd,
      sq.tokens::text                          AS tokens,
      sq.session_ts_start::text                AS session_ts_start,
      sq.session_ts_end::text                  AS session_ts_end,
      sq.last_bearer_at::text                  AS last_bearer_at,
      sq.reason                                AS reason,
      sq.detected_at::text                     AS detected_at
    FROM session_quarantine sq
    WHERE sq.teammate_id = ${teammateId}::uuid
      AND sq.resolved_at IS NULL
    ORDER BY sq.session_ts_end DESC
  `)
  return [...rows].map((r) => ({
    session_id: r.session_id,
    instance_id: r.instance_id,
    cost_usd: Number(r.cost_usd).toFixed(2),
    tokens: Number(r.tokens),
    session_ts_start: r.session_ts_start,
    session_ts_end: r.session_ts_end,
    last_bearer_at: r.last_bearer_at,
    reason: r.reason,
    detected_at: r.detected_at,
  }))
}

export type GrantState = 'active' | 'inactive' | 'revoked' | 'expired'

export const GRANT_INACTIVE_DAYS = 14

export const grantScopeLabel = oauthScopeLabel

export interface Grant extends Record<string, unknown> {
  id: string
  client_id: string
  client_name: string
  client_registered_at: string
  scopes: string[]
  scope_labels: string[]
  state: GrantState
  created_at: string
  last_used_at: string | null
  is_emit: boolean
}

interface GrantRow extends Record<string, unknown> {
  id: string
  client_id: string
  client_name: string
  client_registered_at: string
  scope: string
  state: GrantState
  created_at: string
  last_used_at: string | null
}

function grantStateExpr() {
  return sql`
    CASE
      WHEN t.revoked_at IS NOT NULL THEN 'revoked'
      WHEN t.refresh_expires_at < now() THEN 'expired'
      WHEN COALESCE(t.last_used_at, t.refresh_issued_at)
             >= now() - (${GRANT_INACTIVE_DAYS}::text || ' days')::interval THEN 'active'
      ELSE 'inactive'
    END
  `
}

function projectGrant(r: GrantRow): Grant {
  const scopes = r.scope ? r.scope.split(' ').filter(Boolean) : []
  return {
    id: r.id,
    client_id: r.client_id,
    client_name: r.client_name,
    client_registered_at: r.client_registered_at,
    scopes,
    scope_labels: scopes.map(grantScopeLabel),
    state: r.state,
    created_at: r.created_at,
    last_used_at: r.last_used_at,
    is_emit: scopes.includes('tokenscope.emit'),
  }
}

// why(rls): scoped by an explicit teammate_id predicate, as oauth_token has no RLS policy
export async function getMyGrants(tx: Tx, teammateId: string): Promise<Grant[]> {
  const rows = await tx.execute<GrantRow>(sql`
    SELECT
      t.id::text                AS id,
      c.client_id::text         AS client_id,
      c.client_name             AS client_name,
      c.created_at::text        AS client_registered_at,
      t.scope                   AS scope,
      ${grantStateExpr()}       AS state,
      t.refresh_issued_at::text AS created_at,
      t.last_used_at::text      AS last_used_at
    FROM oauth_token t
    JOIN oauth_client c ON c.client_id = t.client_id
    WHERE t.teammate_id = ${teammateId}::uuid
    ORDER BY COALESCE(t.last_used_at, t.refresh_issued_at) DESC, t.refresh_issued_at DESC
  `)
  return [...rows].map(projectGrant)
}

// why(rbac): region scoping is the caller's job; the admin endpoint runs requireRegionScope first
export interface AdminGrant extends Grant {
  teammate_id: string
  teammate_email: string
  teammate_display_name: string | null
}

export async function getGrantsForTeammate(tx: Tx, teammateId: string): Promise<AdminGrant[]> {
  const rows = await tx.execute<
    GrantRow & { teammate_id: string; teammate_email: string; teammate_display_name: string | null }
  >(sql`
    SELECT
      t.id::text                AS id,
      c.client_id::text         AS client_id,
      c.client_name             AS client_name,
      c.created_at::text        AS client_registered_at,
      t.scope                   AS scope,
      ${grantStateExpr()}       AS state,
      t.refresh_issued_at::text AS created_at,
      t.last_used_at::text      AS last_used_at,
      tm.id::text               AS teammate_id,
      tm.email                  AS teammate_email,
      tm.display_name           AS teammate_display_name
    FROM oauth_token t
    JOIN oauth_client c ON c.client_id = t.client_id
    JOIN teammate tm    ON tm.id = t.teammate_id
    WHERE t.teammate_id = ${teammateId}::uuid
    ORDER BY COALESCE(t.last_used_at, t.refresh_issued_at) DESC, t.refresh_issued_at DESC
  `)
  return [...rows].map((r) => ({
    ...projectGrant(r),
    teammate_id: r.teammate_id,
    teammate_email: r.teammate_email,
    teammate_display_name: r.teammate_display_name,
  }))
}
