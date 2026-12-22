import { createError, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireRegionScope, requireRegionScopeOrNotFound } from '../auth/rbac'
import { projectLastDaySql } from '../projects/end-date'
import type { AgentKind } from '../../shared/agent-cost/types'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface LinkSnapshot {
  projectId: string
  fromDay: string
  toDay: string | null
}

export interface AdminAgent {
  id: string
  kind: AgentKind
  name: string
  foundryResource: string | null
}

export function problem(status: 400 | 404 | 409 | 422, title: string, detail: string): never {
  const kind = status === 404 ? 'not-found' : status === 409 ? 'conflict' : 'validation'
  throw createError({
    statusCode: status,
    statusMessage: title,
    data: { type: `https://tokenscope.example.com/errors/${kind}`, title, status, detail },
  })
}

export const agentNotFound = () =>
  createError({
    statusCode: 404,
    statusMessage: 'Agent not found',
    data: {
      type: 'https://tokenscope.example.com/errors/not-found',
      title: 'Agent not found',
      status: 404,
      detail: 'No agent matches that id.',
    },
  })

// why(rbac): a region admin reaches an agent only when every project it was ever linked to, past links included, is in their region, and a hand-entered agent is their region's own; any other region answers 404, so ids cannot be probed.
export async function loadAdminAgent(event: H3Event, tx: Tx, id: string): Promise<AdminAgent> {
  const [row] = await tx.execute<{
    id: string
    kind: AgentKind
    name: string
    foundry_resource: string | null
    agent_region: string | null
    link_regions: string[]
  }>(sql`
    SELECT a.id::text AS id, a.kind, a.name, a.foundry_resource, a.region_id::text AS agent_region,
           coalesce((SELECT array_agg(DISTINCT p.region_id::text)
                       FROM agent_project_link l JOIN project p ON p.id = l.project_id
                      WHERE l.agent_id = a.id), '{}') AS link_regions
      FROM agent a
     WHERE a.id = ${id}::uuid`)
  if (!row) throw agentNotFound()
  if (row.agent_region) await requireRegionScopeOrNotFound(event, row.agent_region, agentNotFound())
  for (const r of row.link_regions) await requireRegionScopeOrNotFound(event, r, agentNotFound())
  return { id: row.id, kind: row.kind, name: row.name, foundryResource: row.foundry_resource }
}

export async function lockAgent(tx: Tx, agentId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('agent-link:' || ${agentId}))`)
}

async function linksFrom(tx: Tx, agentId: string, fromDay: string): Promise<LinkSnapshot[]> {
  const rows = await tx.execute<{ project_id: string; from_day: string; to_day: string | null }>(sql`
    SELECT project_id::text AS project_id, from_day::text AS from_day, to_day::text AS to_day
      FROM agent_project_link
     WHERE agent_id = ${agentId}::uuid AND (to_day IS NULL OR to_day >= ${fromDay}::date)
     ORDER BY from_day`)
  return [...rows].map((r) => ({ projectId: r.project_id, fromDay: r.from_day, toDay: r.to_day }))
}

// why(invariant): one project per agent per day. Links that start after the new day and have already begun are refused, not deleted, so a move never silently erases a stretch of history; links not yet begun are replaced.
function refuseErasingHistory(before: LinkSnapshot[], fromDay: string, today: string): void {
  const erased = before.find((l) => l.fromDay > fromDay && l.fromDay <= today)
  if (erased) {
    problem(
      409,
      'A later link is in the way',
      `This agent is already linked from ${erased.fromDay}. Choose a day after that, or move that link instead.`,
    )
  }
}

// why(rbac): a move rewrites the links it touches, so each of their projects must be in the caller's region too; otherwise a region admin could end another region's link.
export async function assertLinksInScope(event: H3Event, tx: Tx, before: LinkSnapshot[]): Promise<void> {
  if (before.length === 0) return
  const rows = await tx.execute<{ region_id: string }>(sql`
    SELECT DISTINCT region_id::text AS region_id FROM project WHERE id = ANY(${sql.param(before.map((l) => l.projectId))}::uuid[])`)
  for (const r of rows) await requireRegionScopeOrNotFound(event, r.region_id, agentNotFound())
}

export async function applyAgentLink(
  event: H3Event,
  tx: Tx,
  agentId: string,
  projectId: string,
  fromDay: string,
  today: string,
  createdBy: string,
): Promise<{ before: LinkSnapshot[]; after: LinkSnapshot }> {
  const before = await linksFrom(tx, agentId, fromDay)
  await assertLinksInScope(event, tx, before)
  refuseErasingHistory(before, fromDay, today)
  await tx.execute(sql`DELETE FROM agent_project_link WHERE agent_id = ${agentId}::uuid AND from_day >= ${fromDay}::date`)
  await tx.execute(sql`
    UPDATE agent_project_link SET to_day = ${fromDay}::date - 1
     WHERE agent_id = ${agentId}::uuid AND (to_day IS NULL OR to_day >= ${fromDay}::date)`)
  await tx.execute(sql`
    INSERT INTO agent_project_link (agent_id, project_id, from_day, created_by)
    VALUES (${agentId}::uuid, ${projectId}::uuid, ${fromDay}::date, ${createdBy}::uuid)`)
  return { before, after: { projectId, fromDay, toDay: null } }
}

export async function applyAgentUnlink(
  event: H3Event,
  tx: Tx,
  agentId: string,
  fromDay: string,
  today: string,
): Promise<{ before: LinkSnapshot[] }> {
  const before = await linksFrom(tx, agentId, fromDay)
  if (before.length === 0) problem(409, 'Not linked', 'This agent has no project link from that day on.')
  await assertLinksInScope(event, tx, before)
  refuseErasingHistory(before, fromDay, today)
  await tx.execute(sql`DELETE FROM agent_project_link WHERE agent_id = ${agentId}::uuid AND from_day >= ${fromDay}::date`)
  await tx.execute(sql`
    UPDATE agent_project_link SET to_day = ${fromDay}::date - 1
     WHERE agent_id = ${agentId}::uuid AND (to_day IS NULL OR to_day >= ${fromDay}::date)`)
  return { before }
}

export async function loadLinkableProject(
  event: H3Event,
  tx: Tx,
  projectId: string,
  fromDay: string,
): Promise<{ id: string; code: string; name: string; regionId: string }> {
  const [p] = await tx.execute<{ id: string; code: string; name: string; region_id: string; ended: boolean }>(sql`
    SELECT id::text AS id, code, display_name AS name, region_id::text AS region_id,
           (end_date IS NOT NULL AND ${projectLastDaySql(sql`end_date`)} < ${fromDay}::date) AS ended
      FROM project WHERE id = ${projectId}::uuid`)
  if (!p) problem(404, 'Project not found', 'No project matches that id.')
  await requireRegionScope(event, p.region_id)
  if (p.ended) problem(422, 'Project has ended', `${p.name} ended before that day.`)
  return { id: p.id, code: p.code, name: p.name, regionId: p.region_id }
}
