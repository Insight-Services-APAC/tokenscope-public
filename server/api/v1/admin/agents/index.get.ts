import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { requestClock } from '../../../../utils/request-clock'
import { requireAgentCostOn } from '../../../../agent-cost/gate'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { foundryAccountName, type AgentKind, type AgentLinkHistoryView, type AgentListRow } from '../../../../../shared/agent-cost/types'
import type { AgentListResponse } from '../../../../../shared/schemas/agent-cost'

const LIMIT = 1000

interface Row extends Record<string, unknown> {
  id: string
  kind: AgentKind
  name: string
  foundry_resource: string | null
  first_seen: string | null
  last_seen: string | null
  cost: number | null
  cur_project_id: string | null
  cur_code: string | null
  cur_name: string | null
  cur_from: string | null
  history: AgentLinkHistoryView[]
  total: string
}

export default defineEventHandler(async (event): Promise<AgentListResponse> => {
  requireAgentCostOn(event)
  const caller = await requireRole(event, 'admin')
  const today = requestClock(event).today
  const all = isPlatformAdmin(caller.role)

  return await withRequestRls(event, async (tx) => {
    // why(rbac): scope is written here because RLS does not run for the app connection; a region admin gets their region's hand-entered agents and Foundry agents whose links, past ones included, are all in their region, the same rule the link routes enforce.
    const rows = [
      ...(await tx.execute<Row>(sql`
        WITH cur AS (
          SELECT DISTINCT ON (l.agent_id) l.agent_id, l.project_id, l.from_day
            FROM agent_project_link l
           WHERE l.to_day IS NULL OR l.to_day >= ${today}::date
           ORDER BY l.agent_id, l.from_day)
        SELECT a.id::text AS id, a.kind, a.name, a.foundry_resource,
               a.first_seen::text AS first_seen, a.last_seen::text AS last_seen,
               (SELECT sum(c.cost_usd) FROM agent_cost_day c WHERE c.agent_id = a.id)::float8 AS cost,
               cur.project_id::text AS cur_project_id, p.code AS cur_code, p.display_name AS cur_name,
               cur.from_day::text AS cur_from,
               coalesce((
                 SELECT jsonb_agg(jsonb_build_object(
                          'id', h.id, 'projectId', h.project_id, 'projectCode', hp.code,
                          'projectName', hp.display_name, 'fromDay', h.from_day::text, 'toDay', h.to_day::text)
                        ORDER BY h.from_day)
                   FROM agent_project_link h
                   JOIN project hp ON hp.id = h.project_id
                  WHERE h.agent_id = a.id AND (${all}::boolean OR hp.region_id = ${caller.regionId}::uuid)), '[]'::jsonb) AS history,
               count(*) OVER ()::text AS total
          FROM agent a
          LEFT JOIN cur ON cur.agent_id = a.id
          LEFT JOIN project p ON p.id = cur.project_id
         WHERE ${all}::boolean OR (
                (a.region_id IS NULL OR a.region_id = ${caller.regionId}::uuid)
            AND NOT EXISTS (SELECT 1 FROM agent_project_link x JOIN project xp ON xp.id = x.project_id
                             WHERE x.agent_id = a.id AND xp.region_id <> ${caller.regionId}::uuid))
         ORDER BY (cur.agent_id IS NOT NULL), cost DESC NULLS LAST, lower(a.name), a.id
         LIMIT ${LIMIT}`)),
    ]
    const [s] = await tx.execute<{
      delivered_through: string | null
      first_tagged_day: string | null
      last_run_at: string | null
      last_outcome: string | null
      last_detail: string | null
    }>(sql`
      SELECT delivered_through::text AS delivered_through, first_tagged_day::text AS first_tagged_day,
             to_char(last_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_run_at,
             last_outcome, last_detail
        FROM agent_cost_read_status WHERE id = 1`)
    const agents: AgentListRow[] = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      foundryResource: all ? r.foundry_resource : foundryAccountName(r.foundry_resource),
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      costToDateUsd: r.cost === null ? null : Number(r.cost),
      link: r.cur_project_id
        ? { projectId: r.cur_project_id, projectCode: r.cur_code ?? '', projectName: r.cur_name ?? '', fromDay: r.cur_from ?? '' }
        : null,
      history: r.history,
    }))
    return {
      today,
      total: Number(rows[0]?.total ?? 0),
      agents,
      readStatus: s
        ? {
            deliveredThrough: s.delivered_through,
            firstTaggedDay: s.first_tagged_day,
            lastRunAt: s.last_run_at,
            lastOutcome: s.last_outcome,
            lastDetail: s.last_detail,
          }
        : null,
    }
  })
})
