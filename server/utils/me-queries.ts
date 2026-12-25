import { CODEX_TOOL, codexLowerBoundUsd, type CodexProviderRemainder } from '../../shared/usage/openai-surface'
import { codexCreditEstimate, codexEstimatedUsd, codexMissingRate, codexNativeUsd, codexPricing } from '../usage/codex-pricing'
import { centsUsd, partCents, partCentsNear, sumCents } from '../usage/spend'
import { liveUnpriced, rollupUnpriced } from '../usage/spend/unpriced'
import { sql } from 'drizzle-orm'
import { ACTIVITY_LABEL_MAX, PROJECT_NAME_MAX, cleanDisplayText } from '../../shared/schemas/display-text'
import { settledArm, splitBounds, type RollupGate } from '../usage/rollup-gate'
import { liveRows } from '../usage/me-live-copy'
import { sessionRowsSql } from '../usage/session-rows'
import { frozenRemainderSql, toolCoveredSql, unplacedMoneyShareSql } from '../usage/ladder'
import { assignedOnlySql } from '../usage/assigned-only'
import { timePhase } from '../observability/request-timing'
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
import { allowanceFactsSql, automaticActivitySql, openSpendOf, type AllowanceFactsRow, type OpenSpend } from '../usage/allowance-ask'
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
  unpriced: boolean
  no_project_unpriced: boolean
  used_by_tool: Record<string, number> | null
  unpriced_tools: string[] | null
}

export interface UsageBucket {
  project_code: string
  display_name: string
  cost_usd: string
  // why(invariant): present only when some of the person's usage here has no price; it is the floor the page may state as "at least".
  at_least_usd?: string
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
  at_least_usd?: string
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
  // why(invariant): with some of it unpriced the amount is a floor, as the tool's own row states it.
  const known = Number(row.codex_usd)
  const attributedUsd = pricing && pricing !== 'rate-unavailable' ? (row.codex_missing === true ? codexLowerBoundUsd(known) : known).toFixed(2) : null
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

export async function getMyUsage(...args: Parameters<typeof readMyUsage>): Promise<UsageSummary> {
  return (await readMyUsage(...args)).usage
}

// why(perf): Home and My usage take the open spend from the same read of the person's rows as the summary, never from a second one.
export async function readMyUsage(
  tx: Tx,
  teammateId: string,
  now: Date = new Date(),
  gateIn: RollupGate | null | PromiseLike<RollupGate | null> = null,
  codexWindow?: UsageWindow,
  // why(perf): the split by surface is one statement, left out for a caller that does not send it on; the usage then carries none.
  withSurfaces = true,
): Promise<{ usage: UsageSummary; openSpend: OpenSpend | null; everEmitted: boolean; toolsThisMonth: string[]; usedByTool: Record<string, number>; unpricedTools: string[]; usedUsd: number; assignedUsd: number; cutNoProject: NoProjectCut }> {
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
          ${settledArm(gb, sql`SELECT r.project_id, r.cost_usd, r.tokens, r.tool,
                 ${rollupUnpriced('r')} AS unpriced
            FROM ${rollupLive} r
           WHERE r.teammate_id = ${teammateId}::uuid
             AND r.day >= ${gb.rollupFrom}::date
             AND r.day <= ${gb.rollupTo}::date`)}
          SELECT u.project_id, u.cost_usd, u.tokens, u.tool,
                 ${liveUnpriced('u')} AS unpriced
            FROM ${liveRows(gate, teammateId, gb.liveFrom, spendEndIso)} u
           WHERE u.teammate_id = ${teammateId}::uuid
             AND u.ts_event >= ${gb.liveFrom}::timestamptz
             AND u.ts_event <  ${spendEndIso}::timestamptz`
      : sql`
          SELECT u.project_id, u.cost_usd, u.tokens, u.tool,
                 ${liveUnpriced('u')} AS unpriced
            FROM ${liveOf('v_resolved_usage')} u
           WHERE u.teammate_id = ${teammateId}::uuid
             AND u.ts_event >= ${monthStartIso}::timestamptz
             AND u.ts_event <  ${spendEndIso}::timestamptz`

    const rows = await timePhase('mu-buckets', () => tx.execute<BucketRow>(
      sql`
        WITH
        -- why(perf): one scan of the seam feeds both the contributor lane and the money
        project_tool AS (
          SELECT p2.project_id, p2.tool,
                 SUM(p2.cost_usd) AS cost_usd,
                 SUM(p2.tokens)   AS tokens,
                 SUM(p2.unpriced) AS unpriced
            FROM (${projectUsageSource}) p2
           GROUP BY p2.project_id, p2.tool
        ),
        project_usage AS (
          SELECT project_id,
                 SUM(cost_usd) AS cost_usd,
                 SUM(tokens)   AS tokens,
                 array_agg(tool ORDER BY tool) AS tools,
                 SUM(unpriced) > 0 AS unpriced
            FROM project_tool
           GROUP BY project_id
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
           WHERE pu.project_id IS NOT NULL
        ),
        candidate AS (
          SELECT project_id,
                 bool_or(is_assigned)    AS is_assigned,
                 bool_or(is_contributor) AS is_contributor
            FROM user_project
           GROUP BY project_id
        ),
        bucket AS (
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
          COALESCE(pu.tools, ARRAY[]::text[]) AS tools,
          COALESCE(pu.unpriced, FALSE) AS unpriced
        FROM project p
        JOIN candidate c ON c.project_id = p.id
        LEFT JOIN project_usage pu ON pu.project_id = p.id
        CROSS JOIN LATERAL (${personalBudgetShare({ projectId: sql`p.id`, teammateId, nowIso, monthStartIso, monthEndIso })}) bs
        )
        -- why(invariant): one row even with no bucket, so the usage on no project always says whether it lacks a price
        SELECT b.*, COALESCE(np.unpriced, FALSE) AS no_project_unpriced,
               (SELECT json_object_agg(t.tool, t.usd) FROM (SELECT tool, SUM(cost_usd) AS usd FROM project_tool GROUP BY tool) t) AS used_by_tool,
               (SELECT json_agg(DISTINCT tool) FROM project_tool WHERE unpriced > 0) AS unpriced_tools
          FROM (SELECT 1) one
          LEFT JOIN project_usage np ON np.project_id IS NULL
          LEFT JOIN bucket b ON TRUE
         ORDER BY b.project_code
      `,
    ))
    const all = [...rows]
    return { rows: all.filter((r) => r.project_code !== null), noProjectUnpriced: all[0]?.no_project_unpriced === true, usedByTool: all[0]?.used_by_tool ?? {}, unpricedTools: all[0]?.unpriced_tools ?? [] }
  }

  const baseAllowance = await baseAllowanceUsd(tx)

  const mtdWindow = { startIso: monthStartIso, endIso: spendEndIso }
  const [{ rows, noProjectUnpriced, usedByTool, unpricedTools }, freshRows, { cut: cutNoProject, openSpend, totalUsd: unallocatedUsd, tools: unallocatedTools }, surfaces] = await Promise.all([
    readBuckets(),
    timePhase('mu-fresh', () => readUsageFreshness(tx, teammateId, codexWindow ?? mtdWindow)),
    timePhase('mu-unallocated', async () =>
      getUnallocatedSummary(tx, teammateId, monthStartIso, baseAllowance, spendEndIso, await gateIn, nowIso),
    ),
    withSurfaces ? timePhase('mu-surfaces', () => getMySurfaceSpend(tx, teammateId, monthStartIso, monthEndIso)) : [],
  ])

  const totalCost = rows.reduce((a, r) => a + Number(r.cost_usd), 0)
  // why(invariant): the projects and "Not on a project" are cut from the month's one total, so they add up to it here, and Home and My usage state the same month alike.
  const floor = noProjectUnpriced || rows.some((r) => r.unpriced === true)
  const parts = partCents(
    [...rows.map((r) => ({ key: r.project_code, usd: Number(r.cost_usd), assigned: r.assigned_only === true })), { key: '', usd: unallocatedUsd, assigned: false }],
    (p) => p.key, totalCost + unallocatedUsd, floor,
  )
  const bucketCents = parts.slice(0, -1)
  const { unallocated, tagged_spend } = cutNoProject(parts.at(-1)!.cents, floor)
  let totalTokens = BigInt(0)
  let totalAllocation = 0
  let assignedCost = 0
  let quotaIsGuide = false
  for (const r of rows) {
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
  const usage: UsageSummary = {
    ...(codex ? { codex } : {}),
    ...(codexProvider ? { codex_provider: codexProvider } : {}),
    month_to_date: monthStartIso.slice(0, 7),
    total_cost_usd: centsUsd(bucketCents.reduce((a, p) => a + p.cents, 0)),
    ...(assignedCost > 0 ? { assigned_cost_usd: centsUsd(bucketCents.reduce((a, p) => a + (p.assigned ? p.cents : 0), 0)) } : {}),
    total_tokens: Number(totalTokens),
    total_allocation_usd: totalAllocation.toFixed(2),
    quota_is_guide: quotaIsGuide,
    base_allowance_usd: baseAllowance.toFixed(2),
    total_quota_usd: totalQuotaUsd.toFixed(2),
    buckets: rows.map((r, i) => ({
      project_code: r.project_code,
      display_name: r.display_name == null ? r.display_name : cleanDisplayText(r.display_name, PROJECT_NAME_MAX),
      cost_usd: centsUsd(bucketCents[i]!.cents),
      ...(r.unpriced === true ? { at_least_usd: codexLowerBoundUsd(Number(r.cost_usd)).toFixed(2) } : {}),
      tokens: Number(r.tokens),
      allocation_total_usd: r.assigned_only === true ? '0.00' : Number(r.allocation_total_usd ?? 0).toFixed(2),
      ...(r.assigned_only === true ? {} : { budget_share: r.budget_share, allocation_mode: r.allocation_mode }),
      is_active_now: r.is_active_now,
      source: r.source,
      ended: r.ended,
      tools: Array.isArray(r.tools) ? r.tools : [],
      ...(r.assigned_only === true ? { assigned_only: true as const } : {}),
    })),
    unallocated: { ...unallocated, ...(noProjectUnpriced ? { at_least_usd: codexLowerBoundUsd(unallocatedUsd).toFixed(2) } : {}) },
    tagged_spend,
    surfaces,
    freshness_minutes_ago: freshnessMinutesAgo,
    note:
      [...rows].length === 0
        ? 'No project assignments yet — ask your admin to assign you.'
        : 'Updated from attribution_record (Epic 6 OTel read path).',
  }
  const toolsThisMonth = [...new Set([...usage.buckets.flatMap((b) => b.tools), ...unallocatedTools])]
  return { usage, openSpend, everEmitted: lastEventAt !== null, toolsThisMonth, usedByTool, unpricedTools, usedUsd: totalCost + unallocatedUsd, assignedUsd: assignedCost, cutNoProject }
}


// why(invariant): the parts of "Not on a project", cut to the amount its row states: exact cents under a firm total, each rounded down under a floor.
export type NoProjectCut = (totalCents: number, floor: boolean) => { unallocated: UnallocatedSummary; tagged_spend: TaggedSpend[] }

export async function getUnallocatedSummary(
  tx: Tx,
  teammateId: string,
  monthStartIso: string,
  baseAllowance: number,
  spendEndIso: string,
  gate: RollupGate | null = null,
  // why(perf): the moment the allowance question is asked at; without it the coverage columns are not read and the open spend is null.
  askAt: string | null = null,
): Promise<{ unallocated: UnallocatedSummary; tagged_spend: TaggedSpend[]; openSpend: OpenSpend | null; totalUsd: number; cut: NoProjectCut; tools: string[] }> {
  const lastDayInclusive = new Date(Date.parse(spendEndIso) - 1).toISOString().slice(0, 10)
  const unallocRows = await tx.execute<AllowanceFactsRow & {
    activity: string | null
    automatic: boolean
    kind: 'session' | 'day' | 'provider'
    dismissed: boolean
    frozen: boolean
    cost_usd: string
    tokens: string
    sessions: string
    tool: string | null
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
        SELECT c.conv, c.activity,
               ${askAt === null ? sql`FALSE` : sql`(CASE WHEN COALESCE(c.activity, '') = '' THEN FALSE ELSE ${automaticActivitySql(teammateId, sql`c.conv`, monthStartIso)} END)`} AS automatic,
               c.tool, c.cost, c.tokens,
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
               FALSE AS automatic,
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
               FALSE AS automatic,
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
               FALSE AS automatic,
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
      ),
      totals AS (
        SELECT activity,
               automatic,
               kind,
               dismissed,
               frozen,
               tool,
               SUM(cost)::text   AS cost_usd,
               SUM(tokens)::text AS tokens,
               COUNT(DISTINCT conv)::text AS sessions
          FROM unalloc
         GROUP BY activity, automatic, kind, dismissed, frozen, tool
      )
      SELECT s.*${askAt === null ? sql`` : sql`, ${toolCoveredSql(sql`${teammateId}::uuid`, sql`s.tool`, askAt)} AS covered, f.*`}
        FROM totals s
       ${askAt === null ? sql`` : sql`CROSS JOIN (${allowanceFactsSql(teammateId, askAt)}) f`}
       ORDER BY s.activity NULLS FIRST, s.automatic, s.kind, s.dismissed, s.frozen, s.tool
    `,
  )

  const openSpend = askAt === null ? null : openSpendOf(teammateId, [...unallocRows], askAt)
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
      if (r.tool !== null) acc.tools.add(r.tool)
      byActivity.set(label, acc)
    }
  }
  const activities = [...byActivity.entries()].map(([activity, a]) => ({ activity, usd: a.cost, tokens: Number(a.tokens), sessions: a.sessions, tools: [...a.tools].sort() }))
  const cut: NoProjectCut = (totalCents, floor) => {
    const [untagged, tagged, dismissed, untaggable, frozen] = partCentsNear(
      [untaggedCost, taggedCost, dismissedCost, untaggableCost, frozenCost].map((usd, i) => ({ key: String(i), usd })),
      (p) => p.key, totalCents, floor,
    ).map((p) => p.cents) as [number, number, number, number, number]
    return {
      unallocated: {
        total_cost_usd: centsUsd(totalCents),
        total_tokens: Number(unallocTokens),
        tagged_cost_usd: centsUsd(tagged),
        untagged_cost_usd: centsUsd(untagged),
        needs_tagging_count: needsTaggingSessions + needsTaggingDays,
        needs_tagging_sessions: needsTaggingSessions,
        needs_tagging_days: needsTaggingDays,
        dismissed_cost_usd: centsUsd(dismissed),
        dismissed_count: dismissedCount,
        untaggable_cost_usd: centsUsd(untaggable),
        untaggable_count: untaggableCount,
        ...(frozenCount > 0 ? { frozen_cost_usd: centsUsd(frozen), frozen_count: frozenCount } : {}),
        soft_cap_usd: baseAllowance.toFixed(2),
        over_soft_cap: unallocCost >= baseAllowance,
      },
      tagged_spend: partCentsNear(activities, (a) => a.activity, tagged, floor)
        .map((a) => ({ activity: a.activity, cost_usd: centsUsd(a.cents), tokens: a.tokens, sessions: a.sessions, tools: a.tools }))
        .sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd)),
    }
  }

  return {
    ...cut(sumCents([unallocCost]), false),
    cut,
    openSpend,
    totalUsd: unallocCost,
    tools: [...unallocRows].flatMap((r) => (r.tool === null ? [] : [r.tool])),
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
