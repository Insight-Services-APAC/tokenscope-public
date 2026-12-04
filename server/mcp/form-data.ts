import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { PROJECT_NAME_MAX, cleanDisplayText } from '../../shared/schemas/display-text'
import { getMyProjects, getActivityTypes } from '../utils/me-queries'
import { assignedTagProjects } from '../usage/own-choice'
import { isPreviewOn } from '../db/preview-features'
import type { NamedChoice } from './forms'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export async function loadOwnBudgets(tx: Tx, teammateId: string): Promise<NamedChoice[]> {
  const own = await getMyProjects(tx, teammateId)
  const assigned = (await isPreviewOn(tx, 'ai-budget')) ? await assignedTagProjects(tx, teammateId, []) : []
  return [
    ...own.map((p) => ({ id: p.id, name: p.display_name })),
    ...assigned.map((p) => ({ id: p.id, name: `${p.display_name} (assigned by a manager)` })),
  ]
}

export async function loadActivityChoices(tx: Tx, regionId: string, teammateId: string): Promise<string[]> {
  return (await getActivityTypes(tx, regionId, teammateId)).map((a) => a.label)
}

// why(security): the region is named in the SQL because RLS does not execute for the app connection; the form offers no other region's Business Unit
export async function loadRegionBusinessUnits(tx: Tx, regionId: string): Promise<NamedChoice[]> {
  const rows = await tx.execute<{ id: string; display_name: string }>(sql`
    SELECT ou.id::text AS id, ou.display_name
      FROM org_unit ou
     WHERE ou.region_id = ${regionId}::uuid AND ou.is_cost_owning_unit AND ou.retired_at IS NULL
     ORDER BY ou.path`)
  return [...rows].map((r) => ({ id: r.id, name: cleanDisplayText(r.display_name, PROJECT_NAME_MAX) }))
}
