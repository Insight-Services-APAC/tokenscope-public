import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import type { AssignmentBody, AssignmentPreview } from '../../shared/schemas/usage-assignment'
import { checkTargets, runsProject, type Caller } from './authority'
import {
  coveredPeopleSql,
  estimateAssignment,
  getAssignment,
  splitByShares,
  type AmountStanding,
  type Estimate,
  type PeopleGrant,
} from './read'
import { fetchProjectAllocations } from '../usage/consumption'
import { ONE_PROJECT_PAGE, completeOneProjectSpend } from '../usage/complete-spend'
import { addDays, editFloor, loadAssignment, problem, widens, type Ctx } from './service'

type Tx = PostgresJsDatabase<typeof schema>

export type { PeopleGrant } from './read'

async function grantCoversAll(tx: Tx, grant: PeopleGrant, people: string[], units: string[]): Promise<boolean> {
  if (grant === false) return false
  if (grant === null) return true
  const [r] = await tx.execute<{ ok: boolean }>(sql`
    SELECT NOT EXISTS (
      SELECT 1 FROM (${coveredPeopleSql(people, units)}) c
        JOIN teammate t ON t.id = c.id
        LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
       WHERE NOT COALESCE(ou.id IS NOT NULL AND ${grant}, FALSE)) AS ok`)
  return r?.ok === true
}

type PreviewCtx = Ctx & { today: string }

async function budgetImpact(
  tx: Tx,
  caller: Caller,
  shares: ReadonlyArray<{ projectId: string; pct: number }>,
  estimate: Estimate,
  clock: { at: string; today: string },
): Promise<AssignmentPreview['budget']> {
  if (!estimate.amountsShown || estimate.month === null) return []
  const run: string[] = []
  for (const s of shares) if (await runsProject(tx, caller, s.projectId, clock.at)) run.push(s.projectId)
  if (run.length === 0) return []
  const budgets = await fetchProjectAllocations(tx, run, clock.at)
  const monthStart = `${clock.today.slice(0, 7)}-01`
  const window = { startIso: `${monthStart}T00:00:00.000Z`, endIso: `${addDays(clock.today, 1)}T00:00:00.000Z` }
  const part = new Map(splitByShares(estimate.month.moves, shares).map((p) => [p.projectId, p.usd]))
  const out: AssignmentPreview['budget'] = []
  for (const id of run) {
    const budgetUsd = budgets.get(id) ?? 0
    if (budgetUsd <= 0) continue
    const spent = (await completeOneProjectSpend(tx, id, window, ONE_PROJECT_PAGE)).costUsd
    const after = spent - (estimate.month.alreadyOn.get(id) ?? 0) + (part.get(id) ?? 0)
    out.push({
      projectId: id,
      budgetUsd,
      spentUsd: Math.round(spent * 100) / 100,
      afterUsd: Math.round(Math.max(after, 0) * 100) / 100,
    })
  }
  return out
}

async function auditPreview(
  tx: Tx,
  caller: Caller,
  ctx: PreviewCtx,
  assignmentId: string | undefined,
  input: { people: string[]; units: string[]; shares: Array<{ projectId: string; pct: number }>; fromDay: string; toDay: string | null; tools: string[] | null },
  out: AssignmentPreview,
) {
  await recordAuditEvent(tx, {
    eventType: 'usage-assignment-previewed',
    actorTeammateId: caller.teammateId,
    subjectKind: 'usage-assignment',
    subjectId: assignmentId ?? null,
    payload: {
      before: null,
      after: null,
      context: {
        people: input.people,
        units: input.units,
        shares: input.shares,
        fromDay: input.fromDay,
        toDay: input.toDay,
        tools: input.tools,
        covered: out.coveredCount,
        amountsShown: out.amountsShown,
        wouldCount: out.wouldCount,
        outsideAuthority: out.outsideAuthority,
      },
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  })
}

export async function previewDraft(
  tx: Tx,
  caller: Caller,
  body: AssignmentBody,
  assignmentId: string | undefined,
  ctx: PreviewCtx,
  grant: PeopleGrant,
): Promise<AssignmentPreview> {
  const clock = { at: ctx.at, today: ctx.today }
  if (assignmentId) await getAssignment(tx, caller, clock, assignmentId)
  const floor = await editFloor(tx)
  const before = assignmentId ? await loadAssignment(tx, assignmentId) : undefined
  if (before && before.replaces_id !== null) {
    throw problem(409, 'A waiting change', 'This is a change waiting for acceptance. Change the assignment itself, or withdraw this change.', {
      assignmentId: before.replaces_id,
    })
  }
  const check = await checkTargets(tx, caller, body.people, body.units, before && { people: before.people, units: before.units })
  const outsideAuthority = check.peopleOutside.length + check.unitsOutside.length
  const standing: AmountStanding =
    outsideAuthority > 0 ? 'outside' : (await grantCoversAll(tx, grant, body.people, body.units)) ? 'grant' : 'none'

  let kept = new Set<string>()
  if (before && !widens(before, body)) kept = new Set(before.shares.filter((s) => s.accepted).map((s) => s.project_id))
  const needsAcceptance: string[] = []
  for (const s of body.shares) {
    if (!kept.has(s.projectId) && !(await runsProject(tx, caller, s.projectId, ctx.at))) needsAcceptance.push(s.projectId)
  }
  const { month, ...estimate } = await estimateAssignment(tx, { ...body, assignmentId }, clock, floor, standing)
  const budget = await budgetImpact(tx, caller, body.shares, { ...estimate, month }, clock)
  const out: AssignmentPreview = { ...estimate, needsAcceptance, outsideAuthority, budget }
  await auditPreview(tx, caller, ctx, assignmentId, body, out)
  return out
}

export async function previewStored(
  tx: Tx,
  caller: Caller,
  id: string,
  ctx: PreviewCtx,
  grant: PeopleGrant,
): Promise<AssignmentPreview> {
  const clock = { at: ctx.at, today: ctx.today }
  const view = await getAssignment(tx, caller, clock, id)
  const floor = await editFloor(tx)
  const input = {
    shares: view.shares.map((s) => ({ projectId: s.projectId, pct: s.pct })),
    people: view.people.map((p) => p.id),
    units: view.units.map((u) => u.id),
    fromDay: view.fromDay,
    toDay: view.toDay,
    tools: view.tools,
  }
  const standing: AmountStanding = (await grantCoversAll(tx, grant, input.people, input.units)) ? 'grant' : 'none'
  const { month, ...estimate } = await estimateAssignment(tx, { ...input, assignmentId: view.replacesId ?? id }, clock, floor, standing)
  const out: AssignmentPreview = {
    ...estimate,
    budget: await budgetImpact(tx, caller, input.shares, { ...estimate, month }, clock),
    needsAcceptance: view.shares.filter((s) => !s.accepted).map((s) => s.projectId),
    outsideAuthority: 0,
  }
  await auditPreview(tx, caller, ctx, id, input, out)
  return out
}
