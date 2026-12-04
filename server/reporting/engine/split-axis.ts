import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { ChargebackCoverage, DriverRow } from '../../../shared/reports/types'
import {
  NO_ACTIVITY_KEY,
  NO_ACTIVITY_LABEL,
  NO_ACTIVITY_TAGS_NOTE,
  NO_PROJECT_TYPE_KEY,
  NO_PROJECT_TYPE_LABEL,
  PROJECT_TYPE_LABELS,
  UNKNOWN_PROJECT_TYPE_KEY,
  UNKNOWN_PROJECT_TYPE_LABEL,
  splitAxisGapReason,
  type SplitAxis,
} from '../../../shared/reports/split-axes'
import { activityDisplayLabel } from '../../utils/activity-vocabulary'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface SplitAxisResult {
  rows: DriverRow[]
  headlineUsd: number
  axisNote?: string
}

interface Raw extends Record<string, unknown> {
  key: string | null
  label: string | null
  projects: number | string
  value: string
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

// why(invariant): grouped on the same rollup relation and clamp the report's other axes read, so the rows add up to the same headline; a project row the caller cannot read lands in its own row, never in "On no project".
export async function fetchSplitAxis(
  tx: Tx,
  axis: SplitAxis,
  from: SQL,
  where: SQL,
): Promise<SplitAxisResult> {
  const raws: Raw[] =
    axis === 'project-type'
      ? [
          ...(await tx.execute<Raw>(sql`
            SELECT CASE WHEN u.project_id IS NULL THEN NULL ELSE COALESCE(p.type, ${UNKNOWN_PROJECT_TYPE_KEY}::text) END AS key,
                   NULL::text AS label,
                   COUNT(DISTINCT u.project_id)::int AS projects,
                   COALESCE(SUM(u.cost_usd), 0)::text AS value
            FROM ${from} LEFT JOIN project p ON p.id = u.project_id
            WHERE ${where}
            GROUP BY 1`)),
        ]
      : [
          ...(await tx.execute<Raw>(sql`
            SELECT NULLIF(lower(btrim(u.activity)), '') AS key,
                   MIN(btrim(u.activity)) AS label,
                   0 AS projects,
                   COALESCE(SUM(u.cost_usd), 0)::text AS value
            FROM ${from}
            WHERE ${where}
            GROUP BY 1`)),
        ]

  const headlineUsd = raws.reduce((a, r) => a + Number(r.value), 0)
  const rows: DriverRow[] = raws.map((r) => {
    const usd = Number(r.value)
    const projects = Number(r.projects)
    let key: string
    let label: string
    if (axis === 'project-type') {
      if (r.key === null) {
        key = NO_PROJECT_TYPE_KEY
        label = NO_PROJECT_TYPE_LABEL
      } else if (r.key === UNKNOWN_PROJECT_TYPE_KEY) {
        key = UNKNOWN_PROJECT_TYPE_KEY
        label = UNKNOWN_PROJECT_TYPE_LABEL
      } else {
        key = r.key
        label = PROJECT_TYPE_LABELS[r.key] ?? capitalise(r.key)
      }
    } else if (r.key === null) {
      key = NO_ACTIVITY_KEY
      label = NO_ACTIVITY_LABEL
    } else {
      key = r.key
      label = activityDisplayLabel(r.label ?? r.key)
    }
    return {
      key,
      label,
      usd,
      sharePct: headlineUsd > 0 ? usd / headlineUsd : 0,
      spendClass: 'indicative',
      indicativeReason: 'usage-not-yet-billed',
      ...(axis === 'project-type' && projects > 0 ? { dims: { project_count: String(projects) } } : {}),
    }
  })
  rows.sort((a, b) => b.usd - a.usd || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

  const untagged = axis === 'activity' && rows.length > 0 && rows.every((r) => r.key === NO_ACTIVITY_KEY)
  return { rows, headlineUsd, ...(untagged ? { axisNote: NO_ACTIVITY_TAGS_NOTE } : {}) }
}

export function splitAxisChargebackCoverage(axis: SplitAxis): ChargebackCoverage {
  return { providers: [], gaps: [{ provider: null, reason: splitAxisGapReason(axis) }] }
}
