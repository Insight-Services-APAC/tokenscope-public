import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { csvEscape, csvMetaLine } from '../utils/csv-escape'
import { buildCostOfPursuit, type CostOfPursuit } from '../../shared/schemas/pursuit-outcome'
import { yearToDate, type FinancialCalendar } from '../../shared/reports/financial-year'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { m365Aggregates, m365DisclosureOf, mergeM365Disclosures, rollupLive, type M365AggregateRow } from '../usage/m365-lane'

const NO_DAY = 'no completed day yet this financial year'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface CostOfPursuitFrame {
  yearLabel: string
  from: string
  to: string
  settledThrough: string
}

// why(invariant): a converted project counts only its pursuit days: from its last change to pursuit (or its start) to its first change away from pursuit, read from the ordered type history; with no creation record the first type change is taken as leaving pursuit.
export async function fetchCostOfPursuit(tx: Tx, frame: CostOfPursuitFrame, region: string | null): Promise<CostOfPursuit> {
  const rows = await tx.execute<{ outcome: string | null; usd: string } & M365AggregateRow>(sql`
    WITH scope AS (
      SELECT p.id, p.pursuit_outcome AS outcome, (p.type = 'pursuit') AS is_pursuit,
             (leaving.changed_at AT TIME ZONE 'UTC')::date AS changed_on,
             (entering.entered_at AT TIME ZONE 'UTC')::date AS pursuit_from
        FROM project p
        LEFT JOIN LATERAL (
          SELECT MIN(h.ts) AS changed_at
            FROM (
              SELECT e.ts, e.t, e.created, LAG(e.t) OVER (ORDER BY e.ts, e.created DESC) AS prev
                FROM (
                  SELECT a.ts_recorded AS ts, (a.event_type = 'project-created') AS created,
                         CASE WHEN a.event_type = 'project-created' THEN a.payload->>'type' ELSE a.payload->'changed'->>'type' END AS t
                    FROM audit_event a
                   WHERE a.subject_kind = 'project' AND a.subject_id = p.id
                     AND ((a.event_type = 'project-created' AND a.payload->>'type' IS NOT NULL)
                       OR (a.event_type = 'project-updated' AND a.payload->'changed'->>'type' IS NOT NULL))
                ) e
            ) h
           WHERE NOT h.created AND h.t <> 'pursuit' AND COALESCE(h.prev, 'pursuit') = 'pursuit'
        ) leaving ON true
        LEFT JOIN LATERAL (
          SELECT MAX(a.ts_recorded) AS entered_at
            FROM audit_event a
           WHERE a.subject_kind = 'project' AND a.subject_id = p.id
             AND a.event_type = 'project-updated' AND a.payload->'changed'->>'type' = 'pursuit'
             AND (leaving.changed_at IS NULL OR a.ts_recorded < leaving.changed_at)
        ) entering ON true
       WHERE (p.type = 'pursuit' OR p.pursuit_outcome IS NOT NULL)
         AND (${region}::uuid IS NULL OR p.region_id = ${region}::uuid)
    )
    SELECT s.outcome,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE s.is_pursuit OR (u.day < s.changed_on AND (s.pursuit_from IS NULL OR u.day >= s.pursuit_from))), 0)::text AS usd,
           ${m365Aggregates(sql`u.day`, sql`CASE WHEN s.is_pursuit OR (u.day < s.changed_on AND (s.pursuit_from IS NULL OR u.day >= s.pursuit_from)) THEN u.credits END`)}
      FROM scope s
      JOIN ${rollupLive} u ON u.project_id = s.id
       AND u.day >= ${frame.from}::date AND u.day <= ${frame.to}::date
     GROUP BY s.id, s.outcome
  `)
  const list = [...rows]
  const disclosure = mergeM365Disclosures(list.map((r) => m365DisclosureOf(r)))
  return buildCostOfPursuit(
    list.map((r) => ({ outcome: r.outcome, usageUsd: Number(r.usd) })),
    frame,
    { dollarsIncomplete: m365IncompleteNote(disclosure?.unpricedMonths) },
  )
}

// why(invariant): the table runs from the financial year start to the last settled day, and while no day of the year has settled it says so instead of showing an empty table.
export async function fetchCostOfPursuitForYear(
  tx: Tx,
  calendar: FinancialCalendar,
  settledThrough: string,
  region: string | null,
): Promise<CostOfPursuit> {
  const range = yearToDate(calendar, settledThrough)
  if (!range) {
    return buildCostOfPursuit([], { yearLabel: calendar.yearLabel, from: calendar.yearStart, to: calendar.yearStart, settledThrough }, { noCompletedDay: true })
  }
  return fetchCostOfPursuit(tx, { yearLabel: calendar.yearLabel, from: range.from, to: range.to, settledThrough }, region)
}

export function costOfPursuitToCsv(r: CostOfPursuit): string {
  const lines = [
    csvMetaLine(`# tokenscope cost of pursuit · ${r.yearLabel} to date · ${r.from} to ${r.to} · by project and outcome, never by person`),
    'outcome,pursuits,ai_usage_usd,per_pursuit_usd',
  ]
  if (r.dollarsIncomplete) lines.splice(1, 0, csvMetaLine(`# ${r.dollarsIncomplete}`))
  if (r.noCompletedDay) lines.splice(1, 0, csvMetaLine(`# ${NO_DAY}`))
  for (const row of r.rows) {
    lines.push([csvEscape(row.label), row.pursuits, row.usageUsd.toFixed(2), row.perPursuitUsd === null ? '' : row.perPursuitUsd.toFixed(2)].join(','))
  }
  return lines.join('\n') + '\n'
}
