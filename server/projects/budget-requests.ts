import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { pgErrorCode } from '../db/pg-error'
import { notify, reportCondition, clearCondition } from '../alerts'
import { appendProjectTopup } from '../allocations/append-topup'
import { recordOverride } from '../db/audit-override'
import { topupWarnUsd } from '../db/topup-warning'
import { requireWarningAck } from '../utils/warning-ack'
import { formatUsd, topupWarning } from '../../shared/override-warnings'
import { utcMonthStartOf } from '../../shared/reports/clock'
import { lockProjectRowAt } from './last-manager'
import type { BudgetRequestRow } from '../../shared/schemas/project-budget'

type Tx = PostgresJsDatabase<typeof schema>

export const NOT_A_MEMBER_DETAIL = 'Only current members of a project can ask for more budget on it.'

interface Ctx {
  at: string
  ipAddress: string | null
  userAgent: string | null
}

interface ProjectFacts {
  id: string
  code: string
  display_name: string
  allocation_mode: string
  ended: boolean
  region_id: string | null
}

function problem(statusCode: number, title: string, detail: string) {
  const type =
    statusCode === 404
      ? 'https://tokenscope.example.com/errors/not-found'
      : statusCode === 403
        ? 'https://tokenscope.example.com/errors/forbidden'
        : 'https://tokenscope.example.com/errors/conflict'
  return createError({ statusCode, statusMessage: title, data: { type, title, status: statusCode, detail } })
}

async function projectFacts(tx: Tx, projectId: string, at: string): Promise<ProjectFacts> {
  const [row] = await tx.execute<ProjectFacts & Record<string, unknown>>(sql`
    SELECT id::text AS id, code, display_name, allocation_mode, region_id::text AS region_id,
           (end_date IS NOT NULL AND end_date <= ${at}::timestamptz) AS ended
    FROM project WHERE id = ${projectId}::uuid
  `)
  if (!row) throw problem(404, 'Project not found', 'No project matches the supplied id.')
  return row
}

async function isCurrentMember(tx: Tx, projectId: string, teammateId: string, at: string): Promise<boolean> {
  const rows = await tx.execute<{ ok: boolean }>(sql`
    SELECT TRUE AS ok FROM project_assignment
    WHERE project_id = ${projectId}::uuid AND teammate_id = ${teammateId}::uuid
      AND effective @> ${at}::timestamptz
    LIMIT 1
  `)
  return [...rows].length > 0
}

async function teammateName(tx: Tx, teammateId: string): Promise<string | null> {
  const [row] = await tx.execute<{ name: string | null }>(sql`
    SELECT COALESCE(display_name, email) AS name FROM teammate WHERE id = ${teammateId}::uuid
  `)
  return row?.name ?? null
}

const ROW_SELECT = sql`
  SELECT q.id::text AS id, q.project_id::text AS project_id,
         q.requester_teammate_id::text AS requester_teammate_id,
         rt.display_name AS requester_display_name, rt.email AS requester_email,
         q.amount_usd::text AS amount_usd, q.reason, q.status,
         q.approved_amount_usd::text AS approved_amount_usd,
         dt.display_name AS decided_by_display_name,
         q.decided_at::text AS decided_at, q.decision_note,
         q.created_at::text AS created_at
  FROM quota_request q
  JOIN teammate rt ON rt.id = q.requester_teammate_id
  LEFT JOIN teammate dt ON dt.id = q.decided_by`

export async function listBudgetRequests(
  tx: Tx,
  args: { projectId: string; viewerId: string; canDecide: boolean },
): Promise<{ mine: BudgetRequestRow[]; pending: BudgetRequestRow[] | null }> {
  const mine = await tx.execute<BudgetRequestRow & Record<string, unknown>>(sql`
    ${ROW_SELECT}
    WHERE q.project_id = ${args.projectId}::uuid
      AND q.requester_teammate_id = ${args.viewerId}::uuid
    ORDER BY q.created_at DESC
    LIMIT 20
  `)
  const pending = args.canDecide
    ? await tx.execute<BudgetRequestRow & Record<string, unknown>>(sql`
        ${ROW_SELECT}
        WHERE q.project_id = ${args.projectId}::uuid AND q.status = 'pending'
        ORDER BY q.created_at ASC
      `)
    : null
  return { mine: [...mine], pending: pending ? [...pending] : null }
}

export async function listPendingBudgetRequests(tx: Tx, projectId: string): Promise<BudgetRequestRow[]> {
  const rows = await tx.execute<BudgetRequestRow & Record<string, unknown>>(sql`
    ${ROW_SELECT}
    WHERE q.project_id = ${projectId}::uuid AND q.status = 'pending'
    ORDER BY q.created_at ASC
  `)
  return [...rows]
}

async function loadRow(tx: Tx, requestId: string): Promise<BudgetRequestRow> {
  const [row] = await tx.execute<BudgetRequestRow & Record<string, unknown>>(sql`
    ${ROW_SELECT} WHERE q.id = ${requestId}::uuid
  `)
  return row!
}

export async function fileBudgetRequest(
  tx: Tx,
  args: { projectId: string; requesterId: string; amountUsd: string; reason: string } & Ctx,
): Promise<BudgetRequestRow> {
  // why(rbac): lock, then check membership at the post-lock instant so a member removed while waiting cannot leave a request behind.
  const at = await lockProjectRowAt(tx, args.projectId, args.at)
  const project = await projectFacts(tx, args.projectId, at)
  if (!(await isCurrentMember(tx, args.projectId, args.requesterId, at))) {
    throw problem(403, 'Not a member of this project', NOT_A_MEMBER_DETAIL)
  }
  if (project.ended) {
    throw problem(409, 'Project has ended', 'This project has ended, so its budget can no longer change.')
  }
  const alreadyPending = () =>
    problem(409, 'You already have a pending request', 'You already have a budget request waiting on this project. Withdraw it to ask for a different amount.')
  const [existing] = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM quota_request
    WHERE project_id = ${args.projectId}::uuid AND requester_teammate_id = ${args.requesterId}::uuid
      AND status = 'pending'
    LIMIT 1
  `)
  if (existing) throw alreadyPending()

  let inserted: { id: string } | undefined
  try {
    ;[inserted] = await tx.execute<{ id: string }>(sql`
      INSERT INTO quota_request (project_id, requester_teammate_id, amount_usd, reason, created_at)
      VALUES (${args.projectId}::uuid, ${args.requesterId}::uuid, ${args.amountUsd}::numeric,
              ${args.reason}, ${at}::timestamptz)
      RETURNING id::text AS id
    `)
  } catch (err) {
    if (pgErrorCode(err) === '23505') throw alreadyPending()
    throw err
  }
  const requestId = inserted!.id

  await recordAuditEvent(tx, {
    eventType: 'budget-request-filed',
    actorTeammateId: args.requesterId,
    subjectKind: 'quota_request',
    subjectId: requestId,
    payload: {
      after: { status: 'pending', amount_usd: args.amountUsd },
      context: { project_id: args.projectId, reason: args.reason },
    },
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  })

  const requesterName = await teammateName(tx, args.requesterId)
  await reportCondition(
    tx,
    'quota-request',
    { key: `quota-request:${requestId}`, projectId: args.projectId, regionId: project.region_id, teammateId: args.requesterId },
    {
      line: `Budget request on ${project.code}`,
      quota_request_id: requestId,
      project_code: project.code,
      project_name: project.display_name,
      requester_name: requesterName,
      amount_usd: args.amountUsd,
      reason: args.reason,
      href: `/projects/${encodeURIComponent(project.code)}`,
    },
  )

  return loadRow(tx, requestId)
}

async function resolveRequestInboxItems(tx: Tx, requestId: string): Promise<void> {
  await clearCondition(tx, 'quota-request', `quota-request:${requestId}`)
}

async function notPending(tx: Tx, projectId: string, requestId: string, requesterId?: string) {
  const [row] = await tx.execute<{ status: string; requester: string }>(sql`
    SELECT status, requester_teammate_id::text AS requester FROM quota_request
    WHERE id = ${requestId}::uuid AND project_id = ${projectId}::uuid
  `)
  if (!row || (requesterId !== undefined && row.requester !== requesterId)) {
    return problem(404, 'Budget request not found', 'No budget request with this id on this project.')
  }
  return problem(409, 'Budget request already closed', `This request is already ${row.status}.`)
}

export async function withdrawBudgetRequest(
  tx: Tx,
  args: { projectId: string; requestId: string; requesterId: string } & Ctx,
): Promise<BudgetRequestRow> {
  const updated = await tx.execute<{ id: string }>(sql`
    UPDATE quota_request
    SET status = 'withdrawn', decided_by = ${args.requesterId}::uuid, decided_at = ${args.at}::timestamptz
    WHERE id = ${args.requestId}::uuid AND project_id = ${args.projectId}::uuid
      AND requester_teammate_id = ${args.requesterId}::uuid AND status = 'pending'
    RETURNING id::text AS id
  `)
  if (![...updated][0]) throw await notPending(tx, args.projectId, args.requestId, args.requesterId)

  await recordAuditEvent(tx, {
    eventType: 'budget-request-withdrawn',
    actorTeammateId: args.requesterId,
    subjectKind: 'quota_request',
    subjectId: args.requestId,
    payload: { before: { status: 'pending' }, after: { status: 'withdrawn' }, context: { project_id: args.projectId } },
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  })
  await resolveRequestInboxItems(tx, args.requestId)
  return loadRow(tx, args.requestId)
}

export type BudgetDecision =
  | { kind: 'approve'; amountUsd?: string; note?: string; acknowledgedWarning?: string }
  | { kind: 'reject'; note: string }

export async function decideBudgetRequest(
  tx: Tx,
  args: {
    projectId: string
    requestId: string
    deciderId: string
    via: 'admin' | 'project-manager'
    deciderName?: string
    decision: BudgetDecision
  } & Ctx,
): Promise<BudgetRequestRow> {
  const { decision, at } = args
  // why(invariant): the month comes from the instant the project lock was taken, so an approval that waited over a month's end never adds to the month that closed meanwhile.
  const amountFrom = utcMonthStartOf(at)
  const project = await projectFacts(tx, args.projectId, at)

  const updated =
    decision.kind === 'approve'
      ? await tx.execute<{ requester: string; amount_usd: string; approved_amount_usd: string; reason: string }>(sql`
          UPDATE quota_request
          SET status = 'approved',
              approved_amount_usd = COALESCE(${decision.amountUsd ?? null}::numeric, amount_usd),
              decided_by = ${args.deciderId}::uuid, decided_at = ${at}::timestamptz,
              decision_note = ${decision.note ?? null}
          WHERE id = ${args.requestId}::uuid AND project_id = ${args.projectId}::uuid AND status = 'pending'
          RETURNING requester_teammate_id::text AS requester, amount_usd::text AS amount_usd,
                    approved_amount_usd::text AS approved_amount_usd, reason
        `)
      : await tx.execute<{ requester: string; amount_usd: string; approved_amount_usd: null; reason: string }>(sql`
          UPDATE quota_request
          SET status = 'rejected', decided_by = ${args.deciderId}::uuid, decided_at = ${at}::timestamptz,
              decision_note = ${decision.note}
          WHERE id = ${args.requestId}::uuid AND project_id = ${args.projectId}::uuid AND status = 'pending'
          RETURNING requester_teammate_id::text AS requester, amount_usd::text AS amount_usd,
                    NULL::text AS approved_amount_usd, reason
        `)
  const req = [...updated][0]
  if (!req) throw await notPending(tx, args.projectId, args.requestId)

  const auditContext: Record<string, unknown> = {
    project_id: args.projectId,
    requester_teammate_id: req.requester,
    via: args.via,
  }
  if (decision.kind === 'approve') {
    if (project.ended) {
      throw problem(409, 'Project has ended', 'This project has ended, so its budget can no longer change. Decline the request instead.')
    }
    if (!(await isCurrentMember(tx, args.projectId, req.requester, at))) {
      throw problem(409, 'Requester is no longer a member', 'The person who asked is no longer on this project. Decline the request instead.')
    }
    // why(invariant): a budget is an amount a month, so the top-up starts at the first instant of the UTC month of approval and runs to the baseline's end (open stays open): that month and every later one of the baseline gain the amount, and no closed month changes.
    const [pool] = await tx.execute<{ id: string; effective: string; topup_effective: string }>(sql`
      SELECT id::text AS id, effective::text AS effective,
             tstzrange(${amountFrom}::timestamptz, upper(effective), '[)')::text AS topup_effective
      FROM allocation
      WHERE scope_type = 'project' AND scope_id = ${args.projectId}::uuid
        AND teammate_id IS NULL AND allocation_kind = 'baseline'
        AND effective @> ${at}::timestamptz
      LIMIT 1
    `)
    if (!pool) {
      throw problem(409, 'Set a budget first', 'This project has no budget for the current period, so there is nothing to add to. Set its budget first, then approve the request.')
    }
    const amount = req.approved_amount_usd ?? req.amount_usd
    // why(invariant): the approval creates a top-up, so it gets the same warning, confirmation and audit sentence as adding one by hand.
    const warning = topupWarning(Number(amount), await topupWarnUsd(tx))
    requireWarningAck(warning, decision.acknowledgedWarning)

    const decisionEvt = await recordAuditEvent(tx, {
      eventType: 'budget-request-approved',
      actorTeammateId: args.deciderId,
      subjectKind: 'quota_request',
      subjectId: args.requestId,
      payload: {
        before: { status: 'pending', amount_usd: req.amount_usd },
        after: { status: 'approved', approved_amount_usd: amount },
        context: { ...auditContext, allocation_mode: project.allocation_mode, pool_allocation_id: pool.id },
      },
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
    })

    const topup = await appendProjectTopup(tx, {
      projectId: args.projectId,
      focusedAllocationId: pool.id,
      budgetUsd: amount,
      effective: pool.topup_effective,
      actorTeammateId: args.deciderId,
      at,
      reason: req.reason,
      context: { via: args.via, quota_request_id: args.requestId, amount_from: amountFrom },
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
    })

    if (warning) {
      await recordOverride(tx, {
        actorTeammateId: args.deciderId,
        actorName: args.deciderName ?? 'An approver',
        area: 'topup',
        choice: `to approve a budget request as a top-up of ${formatUsd(Number(amount))}`,
        warning,
        subjectKind: 'quota_request',
        subjectId: args.requestId,
        ipAddress: args.ipAddress,
        userAgent: args.userAgent,
      })
    }

    // why(invariant): a person's cap is one amount for its whole period, checked against the pool's largest month, so it is raised in place; only the pool has a history by month. The period's own cap rows say whether it is split: the project's mode is one flag for all its periods, set by the last save on any of them.
    const raised = await tx.execute(sql`
      UPDATE allocation
      SET budget_usd = budget_usd + ${amount}::numeric, audit_event_id = ${decisionEvt.id}::uuid
      WHERE scope_type = 'project' AND scope_id = ${args.projectId}::uuid
        AND teammate_id = ${req.requester}::uuid
        AND allocation_kind = 'baseline'
        AND effective = ${pool.effective}::tstzrange
      RETURNING id
    `)
    // why(invariant): someone a split in force leaves out has no part of the budget, so the amount approved for them becomes their part; with no split in the period the top-up already raises everyone's even share.
    if ([...raised].length === 0) {
      await tx.execute(sql`
        INSERT INTO allocation
          (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, created_by, audit_event_id, created_event_id, source)
        SELECT 'project', ${args.projectId}::uuid, ${req.requester}::uuid, ${amount}::numeric,
               ${pool.effective}::tstzrange, 'baseline', ${args.deciderId}::uuid, ${decisionEvt.id}::uuid, ${decisionEvt.id}::uuid, 'manual'
         WHERE EXISTS (
           SELECT 1 FROM allocation c
            WHERE c.scope_type = 'project' AND c.scope_id = ${args.projectId}::uuid AND c.teammate_id IS NOT NULL
              AND c.allocation_kind = 'baseline' AND c.effective = ${pool.effective}::tstzrange)
      `)
    }

    await tx.execute(sql`
      UPDATE quota_request SET allocation_id = ${topup.id}::uuid WHERE id = ${args.requestId}::uuid
    `)
  } else {
    await recordAuditEvent(tx, {
      eventType: 'budget-request-rejected',
      actorTeammateId: args.deciderId,
      subjectKind: 'quota_request',
      subjectId: args.requestId,
      payload: {
        before: { status: 'pending', amount_usd: req.amount_usd },
        after: { status: 'rejected', decision_note: decision.note },
        context: auditContext,
      },
      ipAddress: args.ipAddress,
      userAgent: args.userAgent,
    })
  }

  await resolveRequestInboxItems(tx, args.requestId)
  await notify(tx, 'quota-request-decided', req.requester, `quota-request:${args.requestId}`, {
    line:
      decision.kind === 'approve'
        ? `Budget request approved on ${project.code}`
        : `Budget request declined on ${project.code}`,
    quota_request_id: args.requestId,
    project_code: project.code,
    project_name: project.display_name,
    decision: decision.kind === 'approve' ? 'approved' : 'rejected',
    amount_usd: req.amount_usd,
    approved_amount_usd: req.approved_amount_usd,
    ...(decision.kind === 'approve' ? { from_month: amountFrom.slice(0, 7) } : {}),
    note: decision.note ?? null,
    relatedEntityKind: 'project',
    relatedEntityId: args.projectId,
  })

  return loadRow(tx, args.requestId)
}
