import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ActiveTrendPoint } from '../../../shared/reports/types'
import { laneListSql, SECTION_A_USAGE_TOOLS } from '../../../shared/usage/vendor'
import { CLAUDE_CODE_TOOL } from '../../../shared/usage/surface'
import { COPILOT_CLI_TOOL, COPILOT_AGENT_TOOL } from '../../../shared/usage/github-surface'
import { M365_COPILOT_TOOL } from '../../../shared/usage/microsoft-surface'
import type { UsageWindow } from '../params'
import { scopeSql, type UsageScope, rollupFrom } from './scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface TrendPoint {
  day: string
  key: 'claude-code' | 'copilot-cli' | 'copilot-agent' | 'm365-copilot' | 'other'
  value: number
}

export async function fetchSpendTrend(
  tx: Tx,
  scope: UsageScope,
  range: UsageWindow,
): Promise<{ series: TrendPoint[]; windowDays: number }> {
  const rows = await tx.execute<{ day: string; claude: string; copilot: string; agent: string; m365: string; other: string }>(sql`
    SELECT to_char(u.day, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${CLAUDE_CODE_TOOL}), 0)::text AS claude,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${COPILOT_CLI_TOOL}), 0)::text AS copilot,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${COPILOT_AGENT_TOOL}), 0)::text AS agent,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool = ${M365_COPILOT_TOOL}), 0)::text AS m365,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.tool NOT IN (${laneListSql(SECTION_A_USAGE_TOOLS)}) OR u.tool IS NULL), 0)::text AS other
    FROM ${rollupFrom(scope, 'u')}
    WHERE ${scopeSql(scope)}
      AND u.day >= ${range.startIso.slice(0, 10)}::date
      AND u.day <  ${range.endIso.slice(0, 10)}::date
    GROUP BY 1 ORDER BY 1`)
  const series: TrendPoint[] = []
  for (const r of rows) {
    if (Number(r.claude) > 0) series.push({ day: r.day, key: 'claude-code', value: Number(r.claude) })
    if (Number(r.copilot) > 0) series.push({ day: r.day, key: 'copilot-cli', value: Number(r.copilot) })
    if (Number(r.agent) > 0) series.push({ day: r.day, key: 'copilot-agent', value: Number(r.agent) })
    if (Number(r.m365) > 0) series.push({ day: r.day, key: 'm365-copilot', value: Number(r.m365) })
    if (Number(r.other) > 0) series.push({ day: r.day, key: 'other', value: Number(r.other) })
  }
  const windowDays = Math.round(
    (new Date(range.endIso).getTime() - new Date(range.startIso).getTime()) / 86_400_000,
  )
  return { series, windowDays }
}

export async function fetchActiveTrend(
  tx: Tx,
  scope: UsageScope,
  window: UsageWindow,
): Promise<ActiveTrendPoint[]> {
  const rows = await tx.execute<{ day: string; claude: number; copilot: number }>(sql`
    SELECT to_char(u.day, 'YYYY-MM-DD') AS day,
           COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${CLAUDE_CODE_TOOL})::int AS claude,
           COUNT(DISTINCT u.teammate_id) FILTER (WHERE u.tool = ${COPILOT_CLI_TOOL})::int AS copilot
    FROM ${rollupFrom(scope, 'u')}
    WHERE ${scopeSql(scope)}
      AND u.day >= ${window.startIso.slice(0, 10)}::date
      AND u.day <  ${window.endIso.slice(0, 10)}::date
    GROUP BY 1 ORDER BY 1`)
  return [...rows].map((r) => ({
    day: r.day,
    claudeCode: Number(r.claude),
    copilot: Number(r.copilot),
  }))
}
