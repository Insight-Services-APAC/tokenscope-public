import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { aiToolClassOf, type AiToolClass } from '../../shared/usage/me-ai-budget'
import { previewSwitches } from '../db/preview-features'
import { assignedOnlySql } from './assigned-only'
import { m365CreditsSql, m365UnpricedCreditsSql, rollupLive, liveOf } from './m365-lane'
import { settledArm, splitBounds, type RollupGate } from './rollup-gate'
import { liveRows } from './me-live-copy'
import { rollupUnpricedTokens } from './codex-pricing'
import type { SpendWindow } from './complete-spend'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface MyToolProjectSpend {
  projectId: string | null
  code: string | null
  displayName: string | null
  tool: AiToolClass
  usd: number
  credits: number
  unpricedCredits: number
  unpricedTokens: number
  unpricedRecords: number
}

export async function myToolProjectSpend(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null,
  opts: { withM365: boolean },
): Promise<MyToolProjectSpend[]> {
  const b = gate ? splitBounds(gate, window) : null
  const noM365 = (col: SQL): SQL => (opts.withM365 ? sql`TRUE` : sql`${col} <> ${M365_COPILOT_TOOL}`)
  const spend = gate && b
    ? sql`
        ${settledArm(b, sql`SELECT r.project_id, r.tool, r.cost_usd, r.credits,
               COALESCE(${m365UnpricedCreditsSql(sql`r.day`, m365CreditsSql(sql`r.tool`, sql`r.credits`))}, 0) AS unpriced_credits,
               ${rollupUnpricedTokens('r')} AS unpriced_tokens, r.unpriced_records
          FROM ${rollupLive} r
         WHERE r.teammate_id = ${teammateId}::uuid
           AND ${noM365(sql`r.tool`)}
           AND r.day >= ${b.rollupFrom}::date
           AND r.day <= ${b.rollupTo}::date`)}
        SELECT u.project_id, u.tool, u.cost_usd, COALESCE(u.credits, 0) AS credits,
               COALESCE(${m365UnpricedCreditsSql(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}, 0) AS unpriced_credits,
               COALESCE(u.unpriced_tokens, 0) AS unpriced_tokens, COALESCE(u.unpriced_records, 0) AS unpriced_records
          FROM ${liveRows(gate, teammateId, b.liveFrom, window.endIso)} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND ${noM365(sql`u.tool`)}
           AND u.ts_event >= ${b.liveFrom}::timestamptz
           AND u.ts_event <  ${window.endIso}::timestamptz`
    : sql`
        SELECT u.project_id, u.tool, u.cost_usd, COALESCE(u.credits, 0) AS credits,
               COALESCE(${m365UnpricedCreditsSql(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}, 0) AS unpriced_credits,
               COALESCE(u.unpriced_tokens, 0) AS unpriced_tokens, COALESCE(u.unpriced_records, 0) AS unpriced_records
          FROM ${liveOf('v_resolved_usage')} u
         WHERE u.teammate_id = ${teammateId}::uuid
           AND ${noM365(sql`u.tool`)}
           AND u.ts_event >= ${window.startIso}::timestamptz
           AND u.ts_event <  ${window.endIso}::timestamptz`

  const rows = await tx.execute<{
    project_id: string | null
    code: string | null
    display_name: string | null
    tool: string
    usd: string
    credits: string
    unpriced_credits: string
    unpriced_tokens: string
    unpriced_records: string
  }>(sql`
    SELECT s.project_id::text AS project_id, p.code, p.display_name, s.tool,
           COALESCE(SUM(s.cost_usd), 0)::text AS usd,
           COALESCE(SUM(s.credits), 0)::text AS credits,
           COALESCE(SUM(s.unpriced_credits), 0)::text AS unpriced_credits,
           COALESCE(SUM(s.unpriced_tokens), 0)::text AS unpriced_tokens,
           COALESCE(SUM(s.unpriced_records), 0)::text AS unpriced_records
      FROM (${spend}) s
      LEFT JOIN project p ON p.id = s.project_id
     GROUP BY s.project_id, p.code, p.display_name, s.tool
     -- why(invariant): the rows are folded in JavaScript floats below, so a fixed order keeps the total the same whichever plan Postgres picks
     ORDER BY s.project_id NULLS FIRST, s.tool
  `)
  const merged = new Map<string, MyToolProjectSpend>()
  for (const r of rows) {
    const tool = aiToolClassOf(r.tool)
    const key = `${r.project_id ?? ''}|${tool}`
    const prev = merged.get(key)
    const usd = Number(r.usd)
    const credits = Number(r.credits)
    const unpricedCredits = Number(r.unpriced_credits)
    const unpricedTokens = Number(r.unpriced_tokens)
    const unpricedRecords = Number(r.unpriced_records)
    if (prev) {
      prev.usd += usd
      prev.credits += credits
      prev.unpricedCredits += unpricedCredits
      prev.unpricedTokens += unpricedTokens
      prev.unpricedRecords += unpricedRecords
    } else {
      merged.set(key, {
        projectId: r.project_id,
        code: r.code,
        displayName: r.display_name,
        tool,
        usd,
        credits,
        unpricedCredits,
        unpricedTokens,
        unpricedRecords,
      })
    }
  }
  return [...merged.values()]
}

// why(invariant): the quota is a Claude limit (spec: My usage reads it against Claude only), so the quota pace tile measures Claude spend, the same figure the Claude card shows, never the all-tools total. Only Claude's OWN spend on assigned projects is left out of it: assigned usage of another tool says nothing about the Claude quota.
export async function myClaudeQuotaSpend(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null,
): Promise<{ usd: string; assignedUsd: string }> {
  const rows = (await myToolProjectSpend(tx, teammateId, window, gate, { withM365: false })).filter((r) => r.tool === 'claude')
  const total = rows.reduce((a, r) => a + r.usd, 0)
  const ids = [...new Set(rows.map((r) => r.projectId).filter((id): id is string => id !== null))]
  let assigned = 0
  if (ids.length > 0) {
    const found = await tx.execute<{ id: string }>(sql`
      SELECT p.id::text AS id
        FROM project p
       WHERE p.id::text = ANY(${sql.param(ids)}::text[])
         AND ${assignedOnlySql(teammateId, sql`p.id`)}
    `)
    const assignedIds = new Set([...found].map((r) => r.id))
    assigned = rows.filter((r) => r.projectId !== null && assignedIds.has(r.projectId)).reduce((a, r) => a + r.usd, 0)
  }
  return { usd: total.toFixed(2), assignedUsd: assigned.toFixed(2) }
}

export async function myClaudeQuotaSpendIfPreview(
  tx: Tx,
  teammateId: string,
  window: SpendWindow,
  gate: RollupGate | null,
): Promise<{ usd: string; assignedUsd: string } | null> {
  const switches = await previewSwitches(tx)
  if (!switches['ai-budget']) return null
  return myClaudeQuotaSpend(tx, teammateId, window, gate)
}
