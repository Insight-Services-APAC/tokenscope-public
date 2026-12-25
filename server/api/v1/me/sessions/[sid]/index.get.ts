import { createError, defineEventHandler, getRouterParam } from 'h3'
import { CODEX_THREAD_QUERY_SOURCE, CODEX_TOOL } from '../../../../../../shared/usage/openai-surface'
import { codexCreditEstimate, codexEstimatedUsd, codexMissingRate, codexNativeUsd, codexPricing } from '../../../../../usage/codex-pricing'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { conversationKeyMatchSql } from '../../../../../db/conversation-key'
import { timePhase } from '../../../../../observability/request-timing'
import type { SessionDetail } from '../../../../../../shared/schemas/usage'
import { ownDeviceNames } from '../../../../../utils/device-names'
import { fetchRateLinesDuring } from '../../../../../usage/insights'
import { isPreviewOn } from '../../../../../db/preview-features'
import { countsTowardsKey, fetchCountsTowards } from '../../../../../usage/counts-towards'
import { sessionTypical } from '../../../../../usage/session-economics'
import { resolveRollupGate } from '../../../../../usage/rollup-gate'
import { requestClock } from '../../../../../utils/request-clock'
import { kindSplit } from '../../../../../usage/my-session-rows'
import { loadMyWork } from '../../../../../usage/spend/my-sessions'
import { nextMonthStartIso } from '../../../../../utils/period'
import {
  fetchBreakdownCells,
  fetchQuerySourceSplit,
  fidelitySplit,
  pivotByModel,
  repricesFromRateCard,
  sessionCostNote,
  sessionCostText,
  sessionLaneView,
} from '../../../../../usage/breakdowns'

interface HeaderRow extends Record<string, unknown> {
  instance_id: string | null
  tool: string
  region_id: string | null
  region_count: string
  org_unit_id: string | null
  bu_count: string
  project_id: string | null
  project_code: string | null
  project_display_name: string | null
  activity: string | null
  ts_start: string
  month_start: string
  spans_months: boolean
  ts_last: string
  record_count: string
  span_count: string
  tokens: string
  cost_usd: string
  codex_estimated: boolean
  codex_missing: boolean
  codex_native_usd: boolean
  codex_estimated_usd: boolean
  codex_credits: string | null
  has_codex_thread_usage: boolean
  backfilled: boolean
}

export default defineEventHandler(async (event): Promise<SessionDetail> => {
  const session = await requireAuth(event)
  const sidParsed = z.string().min(1).max(256).safeParse(getRouterParam(event, 'sid'))
  if (!sidParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid conversation id' })
  }
  const conversationId = sidParsed.data

  // why(invariant): the header, the month cost and the rollup gate are one snapshot, so a rollup tick between them cannot pair a gate with figures it did not judge.
  return await withRequestRls(event, async (tx) => {
    const headerRows = await timePhase('s-header', () => tx.execute<HeaderRow>(sql`
      SELECT
        MAX(ar.instance_id::text) AS instance_id,
        MAX(ar.tool) AS tool,
        MIN(ar.region_id::text) AS region_id,
        COUNT(DISTINCT ar.region_id)::text AS region_count,
        MIN(ar.org_unit_id::text) AS org_unit_id,
        COUNT(DISTINCT COALESCE(bu.cost_owning_unit_id::text, '-'))::text AS bu_count,
        MAX(ar.project_id::text) AS project_id,
        MAX(p.code) AS project_code,
        MAX(p.display_name) AS project_display_name,
        MAX(ar.activity) AS activity,
        MIN(ar.ts_event)::text AS ts_start,
        date_trunc('month', MIN(ar.ts_event) AT TIME ZONE 'UTC')::date::text AS month_start,
        (date_trunc('month', MIN(ar.ts_event) AT TIME ZONE 'UTC') <> date_trunc('month', MAX(ar.ts_event) AT TIME ZONE 'UTC')) AS spans_months,
        MAX(ar.ts_event)::text AS ts_last,
        COUNT(*)::text AS record_count,
        COUNT(DISTINCT (ar.ts_event, COALESCE(ar.source_run_id, '')))::text AS span_count,
        SUM(ar.tokens)::text AS tokens,
        SUM(ar.cost_usd)::text AS cost_usd,
        bool_or(ar.rate_card_id IS NOT NULL) AS codex_estimated,
        bool_or(${codexMissingRate}) AS codex_missing,
        bool_or(${codexNativeUsd}) AS codex_native_usd,
        bool_or(${codexEstimatedUsd}) AS codex_estimated_usd,
        ${codexCreditEstimate} AS codex_credits,
        bool_or(ar.query_source = ${CODEX_THREAD_QUERY_SOURCE}) AS has_codex_thread_usage,
        COALESCE(bool_or(ar.metadata->>'backfill' = 'true'), FALSE) AS backfilled
      FROM attribution_record ar
      LEFT JOIN project p ON p.id = ar.project_id
      LEFT JOIN v_org_unit_cost_owner bu ON bu.org_unit_id = ar.org_unit_id
      WHERE ar.teammate_id = ${session.teammateId}::uuid
        AND ${conversationKeyMatchSql(conversationId)}
    `))
    const header = [...headerRows][0]
    if (!header || header.record_count === '0' || Number(header.record_count) === 0) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Conversation not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Conversation not found',
          status: 404,
          detail: 'No attributed spend for this conversation under your account.',
        },
      })
    }

    const cells = await timePhase('s-cells', () => fetchBreakdownCells(tx, session.teammateId, [conversationId]))
    const byQuerySource = await timePhase('s-query-source', () => fetchQuerySourceSplit(tx, session.teammateId, conversationId))
    const rateLines =
      repricesFromRateCard(header.tool) && Number(header.region_count) === 1 && Number(header.bu_count) === 1
        ? await fetchRateLinesDuring(tx, header.ts_start, header.ts_last, header.region_id, header.org_unit_id)
        : []
    const lanes = sessionLaneView(cells, { tool: header.tool, rateLines })
    const names = await ownDeviceNames(tx, session.teammateId, [header.instance_id])
    const countsTowards = (await isPreviewOn(tx, 'ai-budget'))
      ? (await fetchCountsTowards(tx, session.teammateId, { sessionIds: [conversationId], dayIds: [] })).get(
          countsTowardsKey('session', conversationId),
        )
      : undefined

    // why(invariant): the window is the session's own UTC month, cut at the request's now, so a still-open month is read the way the Usage page reads it.
    const clock = requestClock(event)
    const nowIso = clock.now
    const monthStart = new Date(`${header.month_start}T00:00:00.000Z`)
    const nextMonth = nextMonthStartIso(monthStart)
    const window = { startIso: monthStart.toISOString(), endIso: nextMonth <= nowIso ? nextMonth : nowIso }
    // why(invariant): a session that spans months is placed by what it cost inside that month, because the distribution it is compared with holds each session's cost in that month only. A session inside one month costs its header total, read in the same statement as its dates; a spanning one is read again and capped at that total, so a live session's later rows can never make the month part larger than the whole.
    const lifetimeCostUsd = Number(header.cost_usd)
    const spansMonths = header.spans_months === true
    let monthCostUsd = lifetimeCostUsd
    if (spansMonths) {
      const inMonthRows = await timePhase('s-month-cost', () => tx.execute<{ cost_usd: string | null }>(sql`
        SELECT SUM(ar.cost_usd)::text AS cost_usd
          FROM attribution_record ar
         WHERE ar.teammate_id = ${session.teammateId}::uuid
           AND ${conversationKeyMatchSql(conversationId)}
           AND ar.ts_event >= ${window.startIso}::timestamptz
           AND ar.ts_event <  ${window.endIso}::timestamptz`))
      monthCostUsd = Math.min(Number([...inMonthRows][0]?.cost_usd ?? 0), lifetimeCostUsd)
    }
    const cacheWrite = lanes.by_token_type.find((l) => l.token_type === 'cache-write')
    const gate = await timePhase('s-gate', () => resolveRollupGate(tx, window, nowIso, session.teammateId))
    const typical = await timePhase('s-typical', () => sessionTypical(tx, session.teammateId, {
      month: header.month_start.slice(0, 7),
      clock,
      window,
      gate,
      costUsd: monthCostUsd,
      spansMonths,
      lifetimeCostUsd,
      tool: header.tool,
      cacheWriteUsd: cacheWrite?.cost_usd == null ? null : Number(cacheWrite.cost_usd),
    }))

    const work = await timePhase('s-kinds', () => loadMyWork(tx, session.teammateId, {
      month: clock.today.slice(0, 7),
      clock,
      only: [{ source: 'session', id: conversationId }],
    }))
    const [item] = work.items

    return {
      by_kind: item ? kindSplit(work, item) : [],
      session_id: conversationId,
      instance_id: header.instance_id,
      device_name: header.instance_id ? (names.get(header.instance_id) ?? null) : null,
      tool: header.tool,
      ...(header.backfilled ? { backfilled: true as const } : {}),
      ...(header.tool === CODEX_TOOL ? {
        codex_pricing: codexPricing(header.codex_estimated, header.codex_missing, header.codex_native_usd, header.codex_estimated_usd),
        ...(header.has_codex_thread_usage ? { has_codex_thread_usage: true as const } : {}),
        ...(header.codex_credits === null ? {} : { openai_credit_estimate: header.codex_credits }),
      } : {}),
      project_id: header.project_id,
      project_code: header.project_code,
      project_display_name: header.project_display_name,
      activity: header.activity,
      ts_start: header.ts_start,
      ts_last: header.ts_last,
      record_count: Number(header.record_count),
      span_count: Number(header.span_count),
      tokens: Number(header.tokens),
      cost_usd: sessionCostText(Number(header.cost_usd)),
      cost_note: sessionCostNote(header.tool, Number(header.cost_usd)),
      priced_per_lane: lanes.priced_per_lane,
      lane_pricing: lanes.lane_pricing,
      lane_pricing_note: lanes.lane_pricing_note,
      matrix: lanes.matrix,
      by_model: pivotByModel(cells),
      by_token_type: lanes.by_token_type,
      by_query_source: byQuerySource,
      cache: lanes.cache,
      fidelity: fidelitySplit(cells),
      ...(countsTowards ? { counts_towards: countsTowards } : {}),
      ...(typical ? { typical } : {}),
    }
  }, { isolationLevel: 'repeatable read' })
})
