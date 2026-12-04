import { createError } from 'h3'
import { sql, type SQL } from 'drizzle-orm'
import type { z } from 'zod'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { notify, reportCondition, clearCondition } from '../alerts'
import { recordAuditEvent } from '../db/audit'
import { assertOrgUnitInRegion } from '../db/org-units'
import type { ProjectRequestBody } from './schemas'
import { LIKE_ESCAPE, escapeLikeLiteral } from '../utils/sql-like'

type Tx = PostgresJsDatabase<typeof schema>

export type ProjectRequestStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn'

interface RowFields {
  id: string
  status: ProjectRequestStatus
  source: string
  requester_teammate_id: string
  requester_name: string | null
  requester_email: string
  suggested_code: string | null
  display_name: string
  type: 'billable' | 'pursuit' | 'internal'
  region_id: string
  region_code: string
  region_name: string
  cost_owning_unit_id: string
  unit_name: string
  wbs_code: string | null
  end_date: Date | null
  proposed_pm_teammate_id: string
  pm_name: string | null
  pm_email: string
  budget_usd: string
  budget_from: Date
  budget_to: Date
  justification: string
  created_at: Date
  decided_by_name: string | null
  decided_at: Date | null
  decision_note: string | null
  created_project_id: string | null
  created_project_code: string | null
  created_project_name: string | null
}

type Row = RowFields & Record<string, unknown>

export type ProjectRequestView = Omit<RowFields, 'end_date' | 'budget_from' | 'budget_to' | 'created_at' | 'decided_at'> & {
  end_date: string | null
  budget_from: string
  budget_to: string
  created_at: string
  decided_at: string | null
}

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString())

function toView(r: Row): ProjectRequestView {
  return {
    ...r,
    end_date: iso(r.end_date),
    budget_from: iso(r.budget_from)!,
    budget_to: iso(r.budget_to)!,
    created_at: iso(r.created_at)!,
    decided_at: iso(r.decided_at),
  }
}

export interface ProjectRequestPage {
  requests: ProjectRequestView[]
  total: number
  offset: number
  limit: number
  has_more: boolean
}

export async function listProjectRequestsPage(tx: Tx, where: SQL, limit = 200, offset = 0): Promise<ProjectRequestPage> {
  const rows = await tx.execute<Row>(sql`
    SELECT pr.id::text AS id, pr.status, pr.source,
           pr.requester_teammate_id::text AS requester_teammate_id,
           rq.display_name AS requester_name, rq.email AS requester_email,
           pr.suggested_code, pr.display_name, pr.type,
           pr.region_id::text AS region_id, r.code AS region_code, r.display_name AS region_name,
           pr.cost_owning_unit_id::text AS cost_owning_unit_id, ou.display_name AS unit_name,
           pr.wbs_code, pr.end_date,
           pr.proposed_pm_teammate_id::text AS proposed_pm_teammate_id,
           pm.display_name AS pm_name, pm.email AS pm_email,
           pr.budget_usd::text AS budget_usd, pr.budget_from, pr.budget_to,
           pr.justification, pr.created_at,
           COALESCE(db.display_name, db.email) AS decided_by_name,
           pr.decided_at, pr.decision_note,
           pr.created_project_id::text AS created_project_id, p.code AS created_project_code,
           p.display_name AS created_project_name
    FROM project_request pr
    JOIN teammate rq ON rq.id = pr.requester_teammate_id
    JOIN teammate pm ON pm.id = pr.proposed_pm_teammate_id
    JOIN region r ON r.id = pr.region_id
    JOIN org_unit ou ON ou.id = pr.cost_owning_unit_id
    LEFT JOIN teammate db ON db.id = pr.decided_by
    LEFT JOIN project p ON p.id = pr.created_project_id
    WHERE ${where}
    ORDER BY (pr.status = 'pending') DESC,
             CASE WHEN pr.status = 'pending' THEN pr.created_at END ASC,
             COALESCE(pr.decided_at, pr.created_at) DESC,
             pr.id
    LIMIT ${limit} OFFSET ${offset}
  `)
  const [counted] = await tx.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM project_request pr WHERE ${where}`)
  const total = Number(counted?.n ?? 0)
  const list = [...rows]
  return {
    requests: list.map((r) => toView(r)),
    total,
    offset,
    limit,
    has_more: offset + list.length < total,
  }
}

export const MAX_PENDING_PER_REQUESTER = 20

export async function listProjectRequests(tx: Tx, where: SQL, limit = 200): Promise<ProjectRequestView[]> {
  return (await listProjectRequestsPage(tx, where, limit)).requests
}

export async function loadProjectRequest(tx: Tx, id: string): Promise<ProjectRequestView | null> {
  return (await listProjectRequests(tx, sql`pr.id = ${id}::uuid`, 1))[0] ?? null
}

export async function createProjectRequestTx(
  tx: Tx,
  requesterId: string,
  body: z.infer<typeof ProjectRequestBody>,
  ctx: { ip: string | null; ua: string | null },
): Promise<ProjectRequestView> {
  const pmId = body.proposed_pm_teammate_id ?? requesterId

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'project-request:' + requesterId}))`)

  if (body.idempotency_key) {
    const [prior] = await tx.execute<{ id: string; same: boolean }>(sql`
      SELECT id::text AS id,
             (display_name = ${body.display_name}
              AND type = ${body.type}
              AND region_id = ${body.region_id}::uuid
              AND cost_owning_unit_id = ${body.cost_owning_unit_id}::uuid
              AND suggested_code IS NOT DISTINCT FROM ${body.suggested_code ?? null}
              AND wbs_code IS NOT DISTINCT FROM ${body.wbs_code || null}
              AND end_date IS NOT DISTINCT FROM ${body.end_date ?? null}::timestamptz
              AND proposed_pm_teammate_id = ${pmId}::uuid
              AND budget_usd = ${body.budget.amount_usd}::numeric
              AND budget_from = ${body.budget.from}::timestamptz
              AND budget_to = ${body.budget.to}::timestamptz
              AND justification = ${body.justification}) AS same
      FROM project_request
      WHERE requester_teammate_id = ${requesterId}::uuid AND idempotency_key = ${body.idempotency_key}::uuid
    `)
    if (prior) {
      if (!prior.same) {
        throw createError({
          statusCode: 422,
          statusMessage: 'This idempotency_key was already used for a different request. Send a new key for new content.',
        })
      }
      return (await loadProjectRequest(tx, prior.id))!
    }
  }

  await assertOrgUnitInRegion(tx, {
    orgUnitId: body.cost_owning_unit_id,
    regionId: body.region_id,
    mustBeActive: true,
    mustBeCostOwning: true,
    statusMessage: 'cost_owning_unit_id is not an active Business Unit in this region',
  })
  const pm = [...(await tx.execute<{ ok: boolean }>(sql`
    SELECT TRUE AS ok FROM teammate
    WHERE id = ${pmId}::uuid AND is_active AND provisional IS NOT TRUE
  `))][0]
  if (!pm) {
    throw createError({ statusCode: 422, statusMessage: 'The proposed project manager must be an existing, active teammate' })
  }

  const [open] = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM project_request
    WHERE requester_teammate_id = ${requesterId}::uuid AND status = 'pending'
  `)
  if (Number(open?.n ?? 0) >= MAX_PENDING_PER_REQUESTER) {
    throw createError({
      statusCode: 409,
      statusMessage: `You already have ${MAX_PENDING_PER_REQUESTER} project requests waiting. Withdraw one or wait for a decision.`,
    })
  }

  const rows = await tx.execute<{ id: string }>(sql`
    INSERT INTO project_request (
      requester_teammate_id, suggested_code, display_name, type, region_id,
      cost_owning_unit_id, wbs_code, end_date, proposed_pm_teammate_id,
      budget_usd, budget_from, budget_to, justification, idempotency_key)
    VALUES (
      ${requesterId}::uuid, ${body.suggested_code ?? null}, ${body.display_name}, ${body.type},
      ${body.region_id}::uuid, ${body.cost_owning_unit_id}::uuid, ${body.wbs_code || null},
      ${body.end_date ?? null}::timestamptz, ${pmId}::uuid,
      ${body.budget.amount_usd}::numeric, ${body.budget.from}::timestamptz, ${body.budget.to}::timestamptz,
      ${body.justification}, ${body.idempotency_key ?? null}::uuid)
    RETURNING id::text AS id
  `)
  const id = [...rows][0]!.id

  await recordAuditEvent(tx, {
    eventType: 'project-request-created',
    actorTeammateId: requesterId,
    subjectKind: 'project_request',
    subjectId: id,
    payload: {
      display_name: body.display_name,
      suggested_code: body.suggested_code ?? null,
      region_id: body.region_id,
      cost_owning_unit_id: body.cost_owning_unit_id,
      proposed_pm_teammate_id: pmId,
      budget_usd: body.budget.amount_usd,
    },
    ipAddress: ctx.ip,
    userAgent: ctx.ua,
  })

  const created = (await loadProjectRequest(tx, id))!
  await notifyRequestSubmitted(tx, created)
  return created
}

export async function findSimilarProjects(
  tx: Tx,
  name: string,
  limit = 8,
): Promise<{ id: string; code: string; display_name: string; region_code: string }[]> {
  const words = [...new Set(name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3))].slice(0, 6)
  if (words.length === 0) return []
  const score = sql.join(
    words.map((w) => {
      const like = `%${escapeLikeLiteral(w)}%`
      return sql`(CASE WHEN p.display_name ILIKE ${like} ESCAPE ${LIKE_ESCAPE} OR p.code ILIKE ${like} ESCAPE ${LIKE_ESCAPE} THEN 1 ELSE 0 END)`
    }),
    sql` + `,
  )
  const rows = await tx.execute<{ id: string; code: string; display_name: string; region_code: string }>(sql`
    SELECT id, code, display_name, region_code FROM (
      SELECT p.id::text AS id, p.code, p.display_name, r.code AS region_code, (${score}) AS score
      FROM project p JOIN region r ON r.id = p.region_id
    ) s
    WHERE score > 0
    ORDER BY score DESC, display_name
    LIMIT ${limit}
  `)
  return [...rows]
}

export async function notifyRequestSubmitted(tx: Tx, req: ProjectRequestView): Promise<void> {
  await reportCondition(
    tx,
    'project-request',
    { key: `project-request:${req.id}`, regionId: req.region_id, teammateId: req.requester_teammate_id },
    {
      line: `Project request: ${req.display_name}`,
      requestId: req.id,
      displayName: req.display_name,
      requesterName: req.requester_name ?? req.requester_email,
      regionCode: req.region_code,
      unitName: req.unit_name,
      budgetUsd: req.budget_usd,
      actionHref: `/admin/project-requests/${req.id}`,
      href: `/admin/project-requests/${req.id}`,
    },
  )
}

export async function closeRequestInboxItems(tx: Tx, requestId: string, _byTeammateId?: string): Promise<void> {
  await clearCondition(tx, 'project-request', `project-request:${requestId}`)
}

export async function notifyRequestDecided(
  tx: Tx,
  req: ProjectRequestView,
  decision: {
    status: 'approved' | 'rejected'
    note: string | null
    projectCode: string | null
    projectName: string | null
  },
): Promise<void> {
  const href = decision.projectCode ? `/projects/${encodeURIComponent(decision.projectCode)}` : '/projects'
  await notify(tx, 'project-request-decided', req.requester_teammate_id, `project-request:${req.id}`, {
    line:
      decision.status === 'approved'
        ? `Project request approved: ${req.display_name}`
        : `Project request not approved: ${req.display_name}`,
    requestId: req.id,
    displayName: req.display_name,
    decision: decision.status,
    note: decision.note,
    projectCode: decision.projectCode,
    projectName: decision.projectName,
    actionHref: href,
    href,
    relatedEntityKind: 'project_request',
    relatedEntityId: req.id,
  })
}
