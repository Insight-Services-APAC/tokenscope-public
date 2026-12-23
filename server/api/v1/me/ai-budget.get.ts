import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac'
import { getValidated } from '../../../utils/validated-body'
import { withRequestRls } from '../../../db/request-rls'
import { previewSwitches } from '../../../db/preview-features'
import { requestClock } from '../../../utils/request-clock'
import { MONTH_REGEX, monthKeyUtc } from '../../../utils/period'
import { DATE_REGEX, resolveReportWindow } from '../../../reporting/params'
import { resolveClosedWindowGates, resolveRollupCoverage } from '../../../usage/rollup-gate'
import { myToolProjectSpend } from '../../../usage/me-tool-spend'
import { centsUsd, leavesOutUnpriced, partCents, sumCents } from '../../../usage/spend'
import { resolveCopilotRatePlan } from '../../../governance/copilot-rate-plan'
import {
  AI_TOOL_CLASSES,
  type AiToolClass,
  type MyAiBudgetBody,
  type MyAiProjectRow,
  type MyAiToolSpend,
} from '../../../../shared/usage/me-ai-budget'
import { CODEX_TOOL, codexLowerBoundUsd } from '../../../../shared/usage/openai-surface'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
})

export default defineEventHandler(async (event): Promise<MyAiBudgetBody> => {
  const session = await requireAuth(event)
  const query = await getValidated(event, Query)

  // why(invariant): coverage, gate and spend are read in one snapshot, so a rollup tick landing between them cannot leave a rollup the gate would have refused.
  return await withRequestRls(event, async (tx) => {
    const switches = await previewSwitches(tx)
    if (!switches['ai-budget']) throw createError({ statusCode: 404, statusMessage: 'Not Found' })

    const teammateId = session.teammateId
    const now = new Date(requestClock(event).now)
    const nowIso = now.toISOString()
    const clampEnd = (startIso: string, endIso: string) =>
      endIso <= nowIso ? endIso : startIso >= nowIso ? startIso : nowIso
    const currentMonth = monthKeyUtc(now)
    const monthWin = resolveReportWindow({ month: currentMonth }, { now })
    const monthWindow = { startIso: monthWin.startIso, endIso: clampEnd(monthWin.startIso, monthWin.endIso) }
    const range = resolveReportWindow({ month: query.month, from: query.from, to: query.to }, { now })
    const rangeWindow = { startIso: range.startIso, endIso: clampEnd(range.startIso, range.endIso) }
    const sameWindow = rangeWindow.startIso === monthWindow.startIso && rangeWindow.endIso === monthWindow.endIso

    const coverage = await resolveRollupCoverage(tx, nowIso, teammateId)
    const gates = await resolveClosedWindowGates(
      tx,
      coverage,
      sameWindow ? [monthWindow] : [monthWindow, rangeWindow],
      nowIso,
      teammateId,
      ['ai-budget'],
    )
    const withM365 = switches['m365-copilot']
    const monthSpend = await myToolProjectSpend(tx, teammateId, monthWindow, gates[0] ?? null, { withM365 })
    const rangeSpend = sameWindow
      ? monthSpend
      : await myToolProjectSpend(tx, teammateId, rangeWindow, gates[1] ?? null, { withM365 })

    const toolTotals = new Map<AiToolClass, { usd: number; credits: number; unpriced: number; unpricedTokens: number; unpricedRecords: number }>()
    for (const r of monthSpend) {
      const t = toolTotals.get(r.tool) ?? { usd: 0, credits: 0, unpriced: 0, unpricedTokens: 0, unpricedRecords: 0 }
      t.usd += r.usd
      t.credits += r.credits
      t.unpriced += r.unpricedCredits
      t.unpricedTokens += r.unpricedTokens
      t.unpricedRecords += r.unpricedRecords
      toolTotals.set(r.tool, t)
    }
    const projects = new Map<string, MyAiProjectRow & { sum: number; lowerBound: boolean; parts: Array<{ tool: AiToolClass; usd: number; unpriced?: boolean }> }>()
    for (const r of rangeSpend) {
      const key = r.projectId ?? ''
      const row = projects.get(key) ?? {
        project_id: r.projectId,
        code: r.code,
        display_name: r.displayName,
        total_usd: '0.00',
        by_tool: [],
        sum: 0,
        parts: [],
        lowerBound: false,
      }
      const unpriced = r.tool === CODEX_TOOL ? leavesOutUnpriced(r) : r.unpricedCredits > 0
      // why(invariant): the row's total is the raw known spend, floored once at the end when any of it is a lower bound (rounding each part first could claim a cent more than is known).
      row.sum += r.usd
      if (unpriced) row.lowerBound = true
      row.parts.push({
        tool: r.tool,
        usd: r.usd,
        ...(r.tool === CODEX_TOOL || unpriced ? { unpriced } : {}),
      })
      projects.set(key, row)
    }
    const monthStr = currentMonth

    let copilotIncludedUsd: number | null = null
    if ((toolTotals.get('github-copilot')?.usd ?? 0) > 0) {
      const enterprises = await tx.execute<{ id: string }>(sql`
        SELECT DISTINCT r.provider_enterprise_id::text AS id
          FROM reconciliation_record r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND r.provider = 'github'
           AND r.provider_enterprise_id IS NOT NULL
           AND r.period_date >= ${monthWindow.startIso.slice(0, 10)}::date
           AND r.period_date < ${monthWin.endIso.slice(0, 10)}::date
      `)
      const ids = [...enterprises].map((e) => e.id)
      if (ids.length === 1) {
        const plan = await resolveCopilotRatePlan(tx, { providerEnterpriseId: ids[0]!, periodMonth: monthStr })
        copilotIncludedUsd = plan.includedAllowanceUsd
      }
    }

    const tools: MyAiToolSpend[] = []
    for (const tool of AI_TOOL_CLASSES) {
      const t = toolTotals.get(tool)
      const codexUnpriced = tool === CODEX_TOOL && t !== undefined && leavesOutUnpriced(t)
      if (!t || (t.usd <= 0 && t.credits <= 0 && !codexUnpriced)) continue
      tools.push({
        tool,
        spend_usd: (codexUnpriced ? codexLowerBoundUsd(t.usd) : t.usd).toFixed(2),
        ...(tool === 'm365-copilot' ? { credits: String(Math.round(t.credits)) } : {}),
        ...(tool === 'm365-copilot' ? { unpriced: t.unpriced > 0 } : {}),
        ...(tool === CODEX_TOOL ? { unpriced: codexUnpriced } : {}),
        ...(tool === 'm365-copilot' && t.unpriced > 0 ? { unpriced_credits: String(Math.round(t.unpriced)) } : {}),
        ...(tool === 'github-copilot' ? { included_usd: copilotIncludedUsd != null && copilotIncludedUsd > 0 ? copilotIncludedUsd.toFixed(2) : null } : {}),
      })
    }

    const rows = [...projects.values()]
      .filter((p) => p.sum > 0 || p.lowerBound)
      .sort((a, b) => b.sum - a.sum || (a.code ?? '').localeCompare(b.code ?? ''))
      .map(({ sum, lowerBound, parts, ...p }) => ({
        ...p,
        by_tool: partCents(parts, (t) => t.tool, sum, lowerBound).map(({ cents, ...t }) => ({ ...t, usd: centsUsd(cents) })),
        total_usd: lowerBound ? codexLowerBoundUsd(sum).toFixed(2) : centsUsd(sumCents([sum])),
      }))

    return {
      month: monthStr,
      today: nowIso.slice(0, 10),
      tools,
      total_usd: (() => {
        const known = [...toolTotals.values()].reduce((a, t) => a + t.usd, 0)
        const codex = toolTotals.get(CODEX_TOOL)
        return (codex && leavesOutUnpriced(codex) ? codexLowerBoundUsd(known) : known).toFixed(2)
      })(),
      where_it_went: rows,
      window: { from: range.from, to: range.to, is_month: range.isMonth, month: range.monthStr },
    }
  }, { isolationLevel: 'repeatable read' })
})
