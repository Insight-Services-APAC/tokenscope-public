import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { activeProjectPredicate } from '../db/project-predicates'
import { timePhase } from '../observability/request-timing'
import { resolveRollupCoverage, resolveRollupGates } from './rollup-gate'
import { sessionRowsSql } from './session-rows'
import { m365RowVisibleSql } from '../m365/people'
import { PROJECT_NAME_MAX, cleanDisplayText } from '../../shared/schemas/display-text'
import { pickSuggestion, type SuggestionCandidate } from '#shared/usage/project-suggestion'
import {
  SUGGESTION_WINDOW_DAYS,
  type DeviceSuggestion,
  type SuggestionsResponse,
  type ToolDaySuggestion,
} from '#shared/schemas/worklist'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface CountRow extends Record<string, unknown> {
  key: string
  project_id: string
  project_code: string
  project_name: string
  n: string
  bookable: boolean
}

// why(security): every read below filters on the caller's own teammate_id in SQL (RLS does not run for the app connection).
// why(history): only the person's own explicit tags (project_basis 'person-tag') are history; a project placed automatically (repo, rule, ladder) is not a choice they made and must not be reinforced.
// Bookable means a current member of a project that has not ended; anything else never shows.

function group(rows: readonly CountRow[]): Map<string, SuggestionCandidate[]> {
  const byKey = new Map<string, SuggestionCandidate[]>()
  for (const r of rows) {
    const list = byKey.get(r.key) ?? []
    list.push({
      project_id: r.project_id,
      project_code: r.project_code,
      project_name: cleanDisplayText(r.project_name, PROJECT_NAME_MAX),
      n: Number(r.n),
      bookable: r.bookable,
    })
    byKey.set(r.key, list)
  }
  return byKey
}

export async function suggestProjects(tx: Tx, teammateId: string, nowIso: string): Promise<SuggestionsResponse> {
  const sinceDay = new Date(Date.parse(nowIso) - SUGGESTION_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)
  // why(perf): the window starts at a UTC midnight so settled days come from the daily session rollup; a mid-day start made splitBounds refuse the rollup, and every call grouped thirty days of raw ledger rows.
  const span = { startIso: `${sinceDay}T00:00:00.000Z`, endIso: nowIso }
  const [gate = null] = await timePhase('sg-gate', async () => {
    const coverage = await resolveRollupCoverage(tx, nowIso, teammateId)
    return resolveRollupGates(tx, coverage, [span], nowIso, teammateId, ['suggestions'])
  })
  const todayDay = nowIso.slice(0, 10)
  const bookable = sql`(${activeProjectPredicate('p')}
        AND EXISTS (SELECT 1 FROM project_assignment pa
                     WHERE pa.project_id = p.id
                       AND pa.teammate_id = ${teammateId}::uuid
                       AND pa.effective @> now()))`

  const [deviceRows, dayRows] = await Promise.all([
    timePhase('sg-devices', () => tx.execute<CountRow>(sql`
      WITH convs AS (
        SELECT sr.instance_id::text AS key, sr.conv, sr.project_id, SUM(sr.cost_usd) AS cost
          FROM (${sessionRowsSql({ teammateId, window: span, gate })}) sr
         WHERE sr.project_id IS NOT NULL
           AND sr.project_basis = 'person-tag'
           AND sr.instance_id IS NOT NULL
         GROUP BY 1, 2, 3
      ), dominant AS (
        SELECT DISTINCT ON (key, conv) key, conv, project_id
          FROM convs
         ORDER BY key, conv, cost DESC, project_id
      ), per AS (
        SELECT key, project_id, COUNT(*) AS n FROM dominant GROUP BY key, project_id
      )
      SELECT per.key, per.project_id::text AS project_id, p.code AS project_code,
             p.display_name AS project_name, per.n::text AS n, ${bookable} AS bookable
        FROM per JOIN project p ON p.id = per.project_id
    `)),
    timePhase('sg-days', () => tx.execute<CountRow>(sql`
      SELECT uu.tool AS key, uu.project_id::text AS project_id, p.code AS project_code,
             p.display_name AS project_name, COUNT(*)::text AS n, ${bookable} AS bookable
        FROM unaccounted_usage uu JOIN project p ON p.id = uu.project_id
       WHERE uu.teammate_id = ${teammateId}::uuid
         AND uu.project_id IS NOT NULL
         AND uu.project_basis = 'person-tag'
         AND uu.dismissed_at IS NULL
         AND ${m365RowVisibleSql(sql`uu.tool`)}
         AND uu.day >= ${sinceDay}::date AND uu.day <= ${todayDay}::date
       GROUP BY uu.tool, uu.project_id, p.code, p.display_name, p.id, p.end_date
    `)),
  ])

  const devices: DeviceSuggestion[] = []
  for (const [key, cands] of group([...deviceRows])) {
    const s = pickSuggestion(cands)
    if (s) devices.push({ instance_id: key, ...s })
  }
  const toolDays: ToolDaySuggestion[] = []
  for (const [key, cands] of group([...dayRows])) {
    const s = pickSuggestion(cands)
    if (s) toolDays.push({ tool: key, ...s })
  }
  return { devices, tool_days: toolDays }
}
