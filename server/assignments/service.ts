import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { pgErrorCode } from '../db/pg-error'
import { clearCondition, clearUnseen, notify, reportCondition } from '../alerts'
import { isProjectManager } from '../auth/org-roles'
import { isPlatformAdmin } from '../../shared/auth/roles'
import {
  assignmentRecipients,
  checkTargets,
  couldAssignToday,
  coversAllTargets,
  hasOrgTree,
  isAssignAdmin,
  runsProject,
  type Caller,
} from './authority'
import {
  LAPSE_AFTER_DAYS,
  CONFIRM_EVERY_DAYS,
  SPLIT_MAX_PEOPLE,
  type AssignmentBody,
  type AssignmentDecisionBody,
  type AssignmentStatus,
  type DefaultProjectBody,
} from '../../shared/schemas/usage-assignment'

type Tx = PostgresJsDatabase<typeof schema>

export interface Ctx {
  at: string
  ipAddress: string | null
  userAgent: string | null
}

export function problem(statusCode: number, title: string, detail: string, extra: Record<string, unknown> = {}) {
  const type =
    statusCode === 404
      ? 'https://tokenscope.example.com/errors/not-found'
      : statusCode === 403
        ? 'https://tokenscope.example.com/errors/forbidden'
        : statusCode === 400 || statusCode === 422
          ? 'https://tokenscope.example.com/errors/invalid'
          : 'https://tokenscope.example.com/errors/conflict'
  return createError({ statusCode, statusMessage: title, data: { type, title, status: statusCode, detail, ...extra } })
}

interface AssignmentRow {
  id: string
  status: AssignmentStatus
  created_by: string
  replaces_id: string | null
  from_day: string
  to_day: string | null
  tools: string[] | null
  activity: string | null
  note: string | null
  confirm_due: string | null
  version: number
}

export interface Loaded extends AssignmentRow {
  shares: Array<{ project_id: string; pct: number; accepted: boolean }>
  people: string[]
  units: string[]
}

function dayOf(at: string): string {
  return new Date(at).toISOString().slice(0, 10)
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function textArray(values: string[] | null) {
  return values === null ? sql`NULL` : sql.param(values)
}

function snapshot(a: Loaded) {
  return {
    status: a.status,
    shares: a.shares.map((s) => ({ projectId: s.project_id, pct: s.pct, accepted: s.accepted })),
    people: a.people,
    units: a.units,
    fromDay: a.from_day,
    toDay: a.to_day,
    tools: a.tools,
    activity: a.activity,
    note: a.note,
  }
}

export async function loadAssignment(tx: Tx, id: string, opts: { lock?: boolean } = {}): Promise<Loaded> {
  const lock = opts.lock ? sql`FOR UPDATE` : sql``
  const [a] = await tx.execute<AssignmentRow & Record<string, unknown>>(sql`
    SELECT id::text AS id, status, created_by::text AS created_by, replaces_id::text AS replaces_id,
           from_day::text AS from_day, to_day::text AS to_day, tools, activity, note,
           confirm_due::text AS confirm_due, version
      FROM usage_assignment WHERE id = ${id}::uuid ${lock}`)
  if (!a) throw problem(404, 'Assignment not found', 'No assignment matches the supplied id.')
  const shares = await tx.execute<{ project_id: string; pct: number; accepted: boolean }>(sql`
    SELECT project_id::text AS project_id, pct, accepted_at IS NOT NULL AS accepted
      FROM usage_assignment_share WHERE assignment_id = ${id}::uuid ORDER BY pct DESC, project_id`)
  const targets = await tx.execute<{ teammate_id: string | null; org_unit_id: string | null }>(sql`
    SELECT teammate_id::text AS teammate_id, org_unit_id::text AS org_unit_id
      FROM usage_assignment_target WHERE assignment_id = ${id}::uuid`)
  return {
    ...a,
    shares: [...shares],
    people: [...targets].flatMap((t) => (t.teammate_id ? [t.teammate_id] : [])),
    units: [...targets].flatMap((t) => (t.org_unit_id ? [t.org_unit_id] : [])),
  }
}

export async function editFloor(tx: Tx): Promise<string> {
  const [r] = await tx.execute<{ d: string }>(sql`SELECT usage_edit_floor()::text AS d`)
  return r!.d
}

interface ProjectFacts {
  id: string
  display_name: string
  region_id: string
  ended: boolean
}

async function projectFacts(tx: Tx, ids: string[], at: string): Promise<Map<string, ProjectFacts>> {
  const rows = await tx.execute<ProjectFacts & Record<string, unknown>>(sql`
    SELECT id::text AS id, display_name, region_id::text AS region_id,
           (end_date IS NOT NULL AND end_date <= ${at}::timestamptz) AS ended
      FROM project WHERE id = ANY(${sql.param(ids)}::uuid[])`)
  return new Map([...rows].map((r) => [r.id, r]))
}

export async function countCovered(tx: Tx, people: string[], units: string[]): Promise<number> {
  const [r] = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM (
      SELECT t.id FROM teammate t WHERE t.id = ANY(${sql.param(people)}::uuid[]) AND NOT t.provisional
      UNION
      SELECT tm.id FROM org_unit u
        JOIN org_unit pu ON pu.path <@ u.path AND pu.region_id = u.region_id
        JOIN teammate tm ON tm.org_unit_id = pu.id AND NOT tm.provisional
       WHERE u.id = ANY(${sql.param(units)}::uuid[])
    ) x`)
  return Number(r?.n ?? 0)
}

async function assignmentsInTheWay(tx: Tx, id: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    WITH mine AS (
      SELECT CASE WHEN t.teammate_id IS NOT NULL THEN 'p:' || t.teammate_id ELSE 'u:' || t.org_unit_id END AS target_key,
             tl.tool, daterange(a.from_day, a.to_day, '[]') AS period
        FROM usage_assignment a
        JOIN usage_assignment_target t ON t.assignment_id = a.id
       CROSS JOIN LATERAL (
         SELECT ut.tool FROM usage_tool ut WHERE a.tools IS NULL
         UNION SELECT x FROM unnest(a.tools) AS x WHERE a.tools IS NOT NULL) tl
       WHERE a.id = ${id}::uuid)
    SELECT DISTINCT c.group_id::text AS id
      FROM usage_assignment_claim c JOIN mine m
        ON m.target_key = c.target_key AND m.tool = c.tool AND m.period && c.period
     WHERE c.group_id <> (SELECT COALESCE(a.replaces_id, a.id) FROM usage_assignment a WHERE a.id = ${id}::uuid)
     LIMIT 5`)
  return [...rows].map((r) => r.id)
}

async function syncAndResolve(tx: Tx, id: string, reason: string, before: string[] = []): Promise<void> {
  await syncClaims(tx, id)
  await tx.execute(sql`SELECT usage_assignment_sync_members(${id}::uuid)`)
  await tx.execute(sql`SELECT usage_assignment_resolve(${id}::uuid, ${reason}, ${sql.param(before)}::uuid[])`)
}

async function syncClaims(tx: Tx, id: string): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(sql`SELECT usage_assignment_sync_claims(${id}::uuid)`)
    })
  } catch (err) {
    if (pgErrorCode(err) === '23514') throw problem(422, 'Unknown tool', 'One of the tools is not known.')
    if (pgErrorCode(err) !== '23P01') throw err
    const inTheWay = await assignmentsInTheWay(tx, id)
    throw problem(
      409,
      'Already covered',
      'Another assignment already covers some of these people or units for some of these days and tools. ' +
        'Change its dates or tools, or end it first.',
      { inTheWay },
    )
  }
}

async function memberIds(tx: Tx, id: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    SELECT DISTINCT teammate_id::text AS id FROM usage_assignment_member WHERE assignment_id = ${id}::uuid`)
  return [...rows].map((r) => r.id)
}

async function audit(tx: Tx, caller: Caller, ctx: Ctx, eventType: string, id: string, payload: Record<string, unknown>) {
  await recordAuditEvent(tx, {
    eventType,
    actorTeammateId: caller.teammateId,
    subjectKind: 'usage-assignment',
    subjectId: id,
    payload,
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  })
}

export function assignmentLine(projects: string[], from: string, to: string | null): string {
  return `${projects.join(', ')}, from ${from}${to ? ` to ${to}` : ''}`
}

async function raiseWaiting(tx: Tx, id: string, facts: Map<string, ProjectFacts>, loaded: Loaded) {
  for (const s of loaded.shares) {
    const p = facts.get(s.project_id)
    if (!p) continue
    const key = `assignment:${id}:${s.project_id}`
    if (s.accepted) {
      await clearCondition(tx, 'assignment-waiting', key)
      continue
    }
    await reportCondition(
      tx,
      'assignment-waiting',
      { key, projectId: s.project_id, regionId: p.region_id },
      {
        line: `${loaded.replaces_id ? 'Change to an assignment: ' : ''}${assignmentLine([p.display_name], loaded.from_day, loaded.to_day)}`,
        href: `/assignments?id=${id}`,
      },
    )
  }
}

async function clearWaiting(tx: Tx, id: string, projectIds: string[]) {
  for (const p of projectIds) await clearCondition(tx, 'assignment-waiting', `assignment:${id}:${p}`)
}

export function confirmKey(id: string, standIn: string | null = null): string {
  return standIn === null ? `assignment:${id}` : `assignment:${id}:for:${standIn}`
}

const EVERY_OPEN_ONE = new Date('9999-01-01T00:00:00Z')

async function clearConfirm(tx: Tx, id: string) {
  await clearUnseen(tx, 'assignment-confirm', EVERY_OPEN_ONE, { prefix: confirmKey(id) })
}

async function tellDecided(tx: Tx, a: Loaded, facts: { line: string; href: string }) {
  const { ids } = await assignmentRecipients(tx, a)
  for (const to of ids) await notify(tx, 'assignment-decided', to, `assignment:${a.id}:v${a.version}`, facts)
}

export function widens(before: Loaded, after: AssignmentBody): boolean {
  if (after.people.some((p) => !before.people.includes(p))) return true
  if (after.units.some((u) => !before.units.includes(u))) return true
  if (after.fromDay < before.from_day) return true
  if (before.to_day !== null && (after.toDay === null || after.toDay > before.to_day)) return true
  if (before.tools !== null && (after.tools === null || after.tools.some((t) => !before.tools!.includes(t)))) return true
  const pct = new Map(before.shares.map((s) => [s.project_id, s.pct]))
  return after.shares.some((s) => pct.get(s.projectId) !== s.pct)
}

async function validateBody(tx: Tx, caller: Caller, body: AssignmentBody, ctx: Ctx, before?: Loaded) {
  const today = dayOf(ctx.at)
  const floor = await editFloor(tx)
  if (body.fromDay < floor && (!before || body.fromDay < before.from_day)) {
    throw problem(422, 'Too far back', `The earliest day an assignment can start is ${floor}.`, { earliestDay: floor })
  }
  const facts = await projectFacts(
    tx,
    body.shares.map((s) => s.projectId),
    ctx.at,
  )
  for (const s of body.shares) {
    const p = facts.get(s.projectId)
    if (!p) throw problem(404, 'Project not found', 'One of the projects does not exist.', { projectId: s.projectId })
    if (p.ended) {
      throw problem(422, 'Project has ended', 'One of the projects has ended; usage cannot be assigned to it.', {
        projectId: s.projectId,
      })
    }
  }
  if (body.tools) {
    const known = await tx.execute<{ tool: string }>(sql`
      SELECT tool FROM usage_tool WHERE tool = ANY(${sql.param(body.tools)}::text[])`)
    if ([...known].length !== body.tools.length) throw problem(422, 'Unknown tool', 'One of the tools is not known.')
  }
  if (body.units.length > 0 && !(await hasOrgTree(tx))) {
    throw problem(422, 'No org tree', 'This deployment has no org tree: name the people instead of units.')
  }
  if (!(await hasOrgTree(tx)) && !isAssignAdmin(caller)) {
    throw problem(403, 'Admins only', 'Without an org tree only admins assign usage.')
  }
  // why(rbac): an edit of a counting assignment that adds nothing may keep a person who has moved elsewhere; anything wider needs authority over everyone in it.
  const addsNothing = before?.status === 'active' && !widens(before, body)
  const check = addsNothing
    ? { peopleOutside: [], unitsOutside: [] }
    : await checkTargets(tx, caller, body.people, body.units, before && { people: before.people, units: before.units })
  if (check.peopleOutside.length + check.unitsOutside.length > 0) {
    throw problem(403, 'Outside your authority', 'You can assign only people in your part of the organisation.', {
      peopleOutside: check.peopleOutside.length,
      unitsOutside: check.unitsOutside.length,
    })
  }
  const covered = await countCovered(tx, body.people, body.units)
  if (body.shares.length > 1 && covered > SPLIT_MAX_PEOPLE && !isPlatformAdmin(caller.role)) {
    throw problem(
      422,
      'Split too large',
      `A split can cover at most ${SPLIT_MAX_PEOPLE} people; this would cover ${covered}. Ask an admin.`,
    )
  }
  return { today, floor, facts, covered }
}

async function writeShares(tx: Tx, caller: Caller, id: string, body: AssignmentBody, ctx: Ctx, keepAccepted: Set<string>) {
  const prior = await tx.execute<{ project_id: string; accepted_by: string | null; accepted_at: string }>(sql`
    SELECT project_id::text AS project_id, accepted_by::text AS accepted_by, accepted_at::text AS accepted_at
      FROM usage_assignment_share WHERE assignment_id = ${id}::uuid AND accepted_at IS NOT NULL`)
  const accepted = new Map([...prior].map((r) => [r.project_id, r]))
  await tx.execute(sql`DELETE FROM usage_assignment_share WHERE assignment_id = ${id}::uuid`)
  let allAccepted = true
  for (const s of body.shares) {
    const kept = keepAccepted.has(s.projectId) ? accepted.get(s.projectId) : undefined
    const runs = kept !== undefined || (await runsProject(tx, caller, s.projectId, ctx.at))
    if (!runs) allAccepted = false
    await tx.execute(sql`
      INSERT INTO usage_assignment_share (assignment_id, project_id, pct, accepted_by, accepted_at)
      VALUES (${id}::uuid, ${s.projectId}::uuid, ${s.pct},
              ${kept ? kept.accepted_by : runs ? caller.teammateId : null}::uuid,
              ${kept ? kept.accepted_at : runs ? ctx.at : null}::timestamptz)`)
  }
  return allAccepted
}

async function writeTargets(tx: Tx, id: string, body: AssignmentBody) {
  await tx.execute(sql`DELETE FROM usage_assignment_target WHERE assignment_id = ${id}::uuid`)
  for (const p of body.people) {
    await tx.execute(sql`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${id}::uuid, ${p}::uuid)`)
  }
  for (const u of body.units) {
    await tx.execute(sql`INSERT INTO usage_assignment_target (assignment_id, org_unit_id) VALUES (${id}::uuid, ${u}::uuid)`)
  }
}

function confirmDue(today: string, toDay: string | null): string | null {
  return toDay === null ? addDays(today, CONFIRM_EVERY_DAYS) : null
}

export async function createAssignment(tx: Tx, caller: Caller, body: AssignmentBody, ctx: Ctx) {
  const v = await validateBody(tx, caller, body, ctx)
  const [row] = await tx.execute<{ id: string }>(sql`
    INSERT INTO usage_assignment (status, created_by, from_day, to_day, tools, activity, note, confirm_due)
    VALUES ('waiting', ${caller.teammateId}::uuid, ${body.fromDay}::date, ${body.toDay}::date,
            ${textArray(body.tools)}::text[], ${body.activity}, ${body.note}, ${confirmDue(v.today, body.toDay)}::date)
    RETURNING id::text AS id`)
  const id = row!.id
  await writeTargets(tx, id, body)
  const allAccepted = await writeShares(tx, caller, id, body, ctx, new Set())
  await tx.execute(sql`
    UPDATE usage_assignment
       SET status = ${allAccepted ? 'active' : 'waiting'},
           accepted_by = ${allAccepted ? caller.teammateId : null}::uuid,
           accepted_at = ${allAccepted ? ctx.at : null}::timestamptz,
           lapse_at = ${allAccepted ? null : ctx.at}::timestamptz + make_interval(days => ${LAPSE_AFTER_DAYS})
     WHERE id = ${id}::uuid`)
  await syncAndResolve(tx, id, 'assignment-created')
  const loaded = await loadAssignment(tx, id)
  if (!allAccepted) await raiseWaiting(tx, id, v.facts, loaded)
  await audit(tx, caller, ctx, 'usage-assignment-created', id, {
    before: null,
    after: snapshot(loaded),
    context: { covered: v.covered },
  })
  return { id, status: loaded.status }
}

// why(rbac): over a counting assignment the maker's own rights last only while some of its people are still theirs; an unaccepted proposal stays theirs to withdraw.
async function actsAsAssigner(tx: Tx, caller: Caller, a: Loaded): Promise<boolean> {
  if (a.created_by !== caller.teammateId) return false
  return a.status !== 'active' || (await couldAssignToday(tx, a.id, a.created_by, 'any'))
}

async function isAssignerOrAdmin(tx: Tx, caller: Caller, a: Loaded): Promise<boolean> {
  if (await actsAsAssigner(tx, caller, a)) return true
  return isAssignAdmin(caller) && (await coversAllTargets(tx, caller, a.id))
}

async function assertAssignerOrAdmin(tx: Tx, caller: Caller, a: Loaded) {
  if (await isAssignerOrAdmin(tx, caller, a)) return
  if (a.created_by === caller.teammateId) {
    throw problem(403, 'Outside your authority', 'You no longer have authority over any of these people or units. Ask an admin to do this.')
  }
  throw problem(403, 'Not yours', 'Only the person who made this assignment, or an admin, can do this.')
}

function assertVersion(a: Loaded, version: number) {
  if (a.version === version) return
  throw problem(409, 'Changed meanwhile', 'Someone changed this assignment after you opened it. Open it again.', {
    version: a.version,
  })
}

async function openChangeOf(tx: Tx, id: string): Promise<Loaded | null> {
  const [r] = await tx.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM usage_assignment
     WHERE replaces_id = ${id}::uuid AND status = 'waiting' FOR UPDATE`)
  return r ? loadAssignment(tx, r.id) : null
}

async function closeChange(tx: Tx, change: Loaded, status: 'deleted' | 'declined' | 'lapsed', ctx: Ctx) {
  await tx.execute(sql`
    UPDATE usage_assignment SET status = ${status}, lapse_at = NULL, updated_at = ${ctx.at}::timestamptz,
           version = version + 1
     WHERE id = ${change.id}::uuid`)
  await syncClaims(tx, change.id)
  await clearWaiting(
    tx,
    change.id,
    change.shares.map((s) => s.project_id),
  )
}

async function bumpVersion(tx: Tx, id: string, ctx: Ctx) {
  await tx.execute(sql`
    UPDATE usage_assignment SET version = version + 1, updated_at = ${ctx.at}::timestamptz WHERE id = ${id}::uuid`)
}

function targetChanges(before: Loaded, people: string[], units: string[]) {
  return {
    peopleAdded: people.filter((p) => !before.people.includes(p)),
    peopleRemoved: before.people.filter((p) => !people.includes(p)),
    unitsAdded: units.filter((u) => !before.units.includes(u)),
    unitsRemoved: before.units.filter((u) => !units.includes(u)),
  }
}

export async function updateAssignment(tx: Tx, caller: Caller, id: string, body: AssignmentBody, version: number, ctx: Ctx) {
  const before = await loadAssignment(tx, id, { lock: true })
  await assertAssignerOrAdmin(tx, caller, before)
  if (before.replaces_id !== null) {
    throw problem(409, 'A waiting change', 'This is a change waiting for acceptance. Change the assignment itself, or withdraw this change.', {
      assignmentId: before.replaces_id,
    })
  }
  if (before.status !== 'waiting' && before.status !== 'active') {
    throw problem(409, 'Not open', `This assignment is ${before.status}; make a new one instead.`)
  }
  assertVersion(before, version)
  const v = await validateBody(tx, caller, body, ctx, before)
  const wider = widens(before, body)
  const keep = new Set(wider ? [] : before.shares.filter((s) => s.accepted).map((s) => s.project_id))
  let needsAcceptance = false
  for (const s of body.shares) {
    if (!keep.has(s.projectId) && !(await runsProject(tx, caller, s.projectId, ctx.at))) needsAcceptance = true
  }
  const replaced = await openChangeOf(tx, id)
  if (replaced) await closeChange(tx, replaced, 'deleted', ctx)

  if (before.status === 'active' && needsAcceptance) {
    const [row] = await tx.execute<{ id: string }>(sql`
      INSERT INTO usage_assignment (status, created_by, replaces_id, from_day, to_day, tools, activity, note, lapse_at)
      VALUES ('waiting', ${caller.teammateId}::uuid, ${id}::uuid, ${body.fromDay}::date, ${body.toDay}::date,
              ${textArray(body.tools)}::text[], ${body.activity}, ${body.note},
              ${ctx.at}::timestamptz + make_interval(days => ${LAPSE_AFTER_DAYS}))
      RETURNING id::text AS id`)
    const changeId = row!.id
    await writeTargets(tx, changeId, body)
    await writeShares(tx, caller, changeId, body, ctx, new Set())
    await syncClaims(tx, changeId)
    await bumpVersion(tx, id, ctx)
    const change = await loadAssignment(tx, changeId)
    await raiseWaiting(tx, changeId, v.facts, change)
    await audit(tx, caller, ctx, 'usage-assignment-change-proposed', id, {
      before: snapshot(before),
      after: snapshot(change),
      context: {
        changeId,
        replacedChangeId: replaced?.id ?? null,
        widened: wider,
        ...targetChanges(before, body.people, body.units),
      },
    })
    return { id, status: before.status, version: before.version + 1, changeId }
  }

  const prevMembers = await memberIds(tx, id)
  await writeTargets(tx, id, body)
  const allAccepted = await writeShares(tx, caller, id, body, ctx, keep)
  const status = allAccepted ? 'active' : 'waiting'
  await tx.execute(sql`
    UPDATE usage_assignment
       SET status = ${status}, from_day = ${body.fromDay}::date, to_day = ${body.toDay}::date,
           tools = ${textArray(body.tools)}::text[], activity = ${body.activity}, note = ${body.note},
           updated_at = ${ctx.at}::timestamptz, version = version + 1,
           confirm_due = ${confirmDue(v.today, body.toDay)}::date,
           end_notice_sent_at = CASE WHEN to_day IS DISTINCT FROM ${body.toDay}::date THEN NULL ELSE end_notice_sent_at END,
           accepted_by = CASE WHEN ${allAccepted} THEN COALESCE(accepted_by, ${caller.teammateId}::uuid) END,
           accepted_at = CASE WHEN ${allAccepted} THEN COALESCE(accepted_at, ${ctx.at}::timestamptz) END,
           lapse_at = CASE WHEN ${allAccepted} THEN NULL
                           ELSE ${ctx.at}::timestamptz + make_interval(days => ${LAPSE_AFTER_DAYS}) END
     WHERE id = ${id}::uuid`)
  await syncAndResolve(tx, id, 'assignment-changed', prevMembers)
  const removed = before.shares.map((s) => s.project_id).filter((p) => !body.shares.some((s) => s.projectId === p))
  await clearWaiting(tx, id, removed)
  const loaded = await loadAssignment(tx, id)
  await raiseWaiting(tx, id, v.facts, loaded)
  await clearConfirm(tx, id)
  await audit(tx, caller, ctx, 'usage-assignment-changed', id, {
    before: snapshot(before),
    after: snapshot(loaded),
    context: {
      widened: wider,
      replacedChangeId: replaced?.id ?? null,
      ...targetChanges(before, body.people, body.units),
    },
  })
  return { id, status, version: loaded.version, changeId: null }
}

async function applyChange(tx: Tx, caller: Caller, change: Loaded, ctx: Ctx): Promise<Loaded> {
  const id = change.replaces_id!
  const before = await loadAssignment(tx, id)
  if (before.status !== 'active') {
    throw problem(409, 'No longer in force', `The assignment this would change is ${before.status}.`)
  }
  const today = dayOf(ctx.at)
  const prevMembers = await memberIds(tx, id)
  await tx.execute(sql`DELETE FROM usage_assignment_target WHERE assignment_id = ${id}::uuid`)
  await tx.execute(sql`
    INSERT INTO usage_assignment_target (assignment_id, teammate_id, org_unit_id)
    SELECT ${id}::uuid, teammate_id, org_unit_id FROM usage_assignment_target WHERE assignment_id = ${change.id}::uuid`)
  await tx.execute(sql`DELETE FROM usage_assignment_share WHERE assignment_id = ${id}::uuid`)
  await tx.execute(sql`
    INSERT INTO usage_assignment_share (assignment_id, project_id, pct, accepted_by, accepted_at)
    SELECT ${id}::uuid, project_id, pct, accepted_by, accepted_at
      FROM usage_assignment_share WHERE assignment_id = ${change.id}::uuid`)
  await tx.execute(sql`
    UPDATE usage_assignment
       SET from_day = ${change.from_day}::date, to_day = ${change.to_day}::date,
           tools = ${textArray(change.tools)}::text[], activity = ${change.activity}, note = ${change.note},
           updated_at = ${ctx.at}::timestamptz, version = version + 1,
           confirm_due = ${confirmDue(today, change.to_day)}::date,
           end_notice_sent_at = CASE WHEN to_day IS DISTINCT FROM ${change.to_day}::date THEN NULL ELSE end_notice_sent_at END,
           accepted_by = ${caller.teammateId}::uuid, accepted_at = ${ctx.at}::timestamptz,
           decided_by = ${caller.teammateId}::uuid, decided_at = ${ctx.at}::timestamptz
     WHERE id = ${id}::uuid`)
  await syncAndResolve(tx, id, 'assignment-changed', prevMembers)
  await tx.execute(sql`DELETE FROM usage_assignment WHERE id = ${change.id}::uuid`)
  await clearConfirm(tx, id)
  const after = await loadAssignment(tx, id)
  await audit(tx, caller, ctx, 'usage-assignment-changed', id, {
    before: snapshot(before),
    after: snapshot(after),
    context: { acceptedChangeId: change.id, widened: true, ...targetChanges(before, after.people, after.units) },
  })
  return after
}

export async function decideAssignment(
  tx: Tx,
  caller: Caller & { isProjectAdmin: (regionId: string) => boolean },
  id: string,
  body: AssignmentDecisionBody,
  ctx: Ctx,
) {
  const { decision } = body
  const peek = await loadAssignment(tx, id)
  if (peek.replaces_id !== null) await loadAssignment(tx, peek.replaces_id, { lock: true })
  const a = await loadAssignment(tx, id, { lock: true })
  if (a.status !== 'waiting') throw problem(409, 'Not waiting', `This assignment is ${a.status}.`)
  const isChange = a.replaces_id !== null
  const subject = a.replaces_id ?? id
  const facts = await projectFacts(
    tx,
    a.shares.map((s) => s.project_id),
    ctx.at,
  )
  const mine: string[] = []
  for (const s of a.shares.filter((x) => !x.accepted)) {
    const p = facts.get(s.project_id)
    if (!p) continue
    if (caller.isProjectAdmin(p.region_id) || (await isProjectManager(tx, caller.teammateId, s.project_id, ctx.at))) {
      mine.push(s.project_id)
    }
  }
  if (mine.length === 0) {
    throw problem(403, 'Not waiting for you', "Only the managers of this assignment's projects can decide it.")
  }
  assertVersion(a, body.version)
  const [due] = await tx.execute<{ lapsed: boolean }>(sql`
    SELECT lapse_at IS NOT NULL AND lapse_at <= ${ctx.at}::timestamptz AS lapsed
      FROM usage_assignment WHERE id = ${id}::uuid`)
  if (due?.lapsed === true) {
    throw problem(409, 'Lapsed', `This assignment waited more than ${LAPSE_AFTER_DAYS} days and has lapsed. Ask for a new one.`)
  }
  const acceptedBefore = a.shares.filter((s) => s.accepted).map((s) => s.project_id)
  const names = a.shares.map((s) => facts.get(s.project_id)?.display_name ?? 'a project')
  const what = isChange ? 'change to ' : ''
  if (decision === 'decline') {
    await tx.execute(sql`
      UPDATE usage_assignment SET decided_by = ${caller.teammateId}::uuid, decided_at = ${ctx.at}::timestamptz
       WHERE id = ${id}::uuid`)
    if (isChange) {
      await closeChange(tx, a, 'declined', ctx)
      await bumpVersion(tx, subject, ctx)
    } else {
      await tx.execute(sql`
        UPDATE usage_assignment SET status = 'declined', lapse_at = NULL, updated_at = ${ctx.at}::timestamptz,
               version = version + 1
         WHERE id = ${id}::uuid`)
      await syncAndResolve(tx, id, 'assignment-declined')
      await clearWaiting(
        tx,
        id,
        a.shares.map((s) => s.project_id),
      )
    }
    await tellDecided(tx, a, {
      line: `Declined: ${what}${assignmentLine(names, a.from_day, a.to_day)}`,
      href: `/assignments?id=${subject}`,
    })
    await audit(tx, caller, ctx, 'usage-assignment-declined', id, {
      before: { status: a.status, accepted: acceptedBefore },
      after: { status: 'declined', accepted: acceptedBefore },
      context: { projects: mine, note: body.note, changeTo: a.replaces_id },
    })
    return { id, status: 'declined' as const, assignmentId: subject }
  }
  const ended = a.shares.filter((s) => facts.get(s.project_id)?.ended === true).map((s) => s.project_id)
  if (ended.length > 0) {
    throw problem(409, 'Project has ended', 'One of the projects has ended since this was asked for. Decline it; a new one can be made without that project.', {
      projectIds: ended,
    })
  }
  if (!(await couldAssignToday(tx, id, a.created_by, 'all'))) {
    throw problem(409, 'No longer theirs to assign', 'The person who asked for this no longer has authority over all of these people or units. Decline it; someone who has that authority, or an admin, can ask again.')
  }
  await tx.execute(sql`
    UPDATE usage_assignment_share SET accepted_by = ${caller.teammateId}::uuid, accepted_at = ${ctx.at}::timestamptz
     WHERE assignment_id = ${id}::uuid AND project_id = ANY(${sql.param(mine)}::uuid[]) AND accepted_at IS NULL`)
  await clearWaiting(tx, id, mine)
  const [left] = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM usage_assignment_share WHERE assignment_id = ${id}::uuid AND accepted_at IS NULL`)
  let status: AssignmentStatus = 'waiting'
  await tx.execute(sql`
    UPDATE usage_assignment SET version = version + 1, updated_at = ${ctx.at}::timestamptz WHERE id = ${id}::uuid`)
  if (Number(left?.n ?? 0) === 0) {
    status = 'active'
    if (isChange) {
      await applyChange(tx, caller, await loadAssignment(tx, id), ctx)
    } else {
      await tx.execute(sql`
        UPDATE usage_assignment SET status = 'active', accepted_by = ${caller.teammateId}::uuid,
               accepted_at = ${ctx.at}::timestamptz, decided_by = ${caller.teammateId}::uuid,
               decided_at = ${ctx.at}::timestamptz, lapse_at = NULL, updated_at = ${ctx.at}::timestamptz
         WHERE id = ${id}::uuid`)
      await syncAndResolve(tx, id, 'assignment-accepted')
    }
    await tellDecided(tx, a, {
      line: `Accepted: ${what}${assignmentLine(names, a.from_day, a.to_day)}`,
      href: `/assignments?id=${subject}`,
    })
  }
  await audit(tx, caller, ctx, 'usage-assignment-accepted', id, {
    before: { status: a.status, accepted: acceptedBefore },
    after: { status, accepted: [...acceptedBefore, ...mine] },
    context: { projects: mine, note: body.note, changeTo: a.replaces_id },
  })
  return { id, status, assignmentId: subject }
}

export async function endAssignment(tx: Tx, caller: Caller, id: string, toDay: string | undefined, ctx: Ctx) {
  const a = await loadAssignment(tx, id, { lock: true })
  if (a.replaces_id !== null) {
    throw problem(409, 'A waiting change', 'This is a change waiting for acceptance. Withdraw it, or end the assignment itself.', {
      assignmentId: a.replaces_id,
    })
  }
  const allowed =
    (await actsAsAssigner(tx, caller, a)) ||
    isPlatformAdmin(caller.role) ||
    (await coversAllTargets(tx, caller, id)) ||
    (await anyProjectManager(tx, caller, a, ctx.at))
  if (!allowed) throw problem(403, 'Not allowed', 'You cannot end this assignment.')
  if (a.status !== 'active' && a.status !== 'waiting') throw problem(409, 'Not open', `This assignment is ${a.status}.`)
  const today = dayOf(ctx.at)
  const notStarted = today < a.from_day
  let end = today
  if (!notStarted && toDay !== undefined && toDay < today) {
    if (!(await isAssignerOrAdmin(tx, caller, a))) {
      throw problem(403, 'From today only', 'You can end this assignment from today. Only its assigner or an admin can end it from an earlier day.')
    }
    if (toDay < a.from_day) {
      throw problem(422, 'Before its start', 'That day is before the assignment started. Delete the assignment to undo all of it.')
    }
    const floor = await editFloor(tx)
    end = toDay < floor ? floor : toDay
  }
  if (a.to_day !== null && a.to_day < end) end = a.to_day
  const prevMembers = await memberIds(tx, id)
  if (notStarted) {
    await tx.execute(sql`
      UPDATE usage_assignment SET status = 'deleted', lapse_at = NULL, updated_at = ${ctx.at}::timestamptz,
             version = version + 1
       WHERE id = ${id}::uuid`)
  } else {
    await tx.execute(sql`
      UPDATE usage_assignment SET to_day = ${end}::date, confirm_due = NULL, updated_at = ${ctx.at}::timestamptz,
             end_notice_day = ${end}::date, version = version + 1
       WHERE id = ${id}::uuid`)
  }
  await syncAndResolve(tx, id, 'assignment-ended', prevMembers)
  await clearConfirm(tx, id)
  const change = await openChangeOf(tx, id)
  if (change) await closeChange(tx, change, 'deleted', ctx)
  if (notStarted) {
    await clearWaiting(
      tx,
      id,
      a.shares.map((s) => s.project_id),
    )
  }
  await audit(tx, caller, ctx, 'usage-assignment-ended', id, {
    before: { status: a.status, toDay: a.to_day },
    after: notStarted ? { status: 'deleted', toDay: a.to_day } : { status: a.status, toDay: end },
    context: { withdrawn: notStarted, droppedChangeId: change?.id ?? null },
  })
  return notStarted ? { id, status: 'deleted' as const, toDay: null } : { id, status: a.status, toDay: end }
}

async function anyProjectManager(tx: Tx, caller: Caller, a: Loaded, at: string): Promise<boolean> {
  for (const s of a.shares) if (await isProjectManager(tx, caller.teammateId, s.project_id, at)) return true
  return false
}

export async function deleteAssignment(tx: Tx, caller: Caller, id: string, ctx: Ctx) {
  const peek = await loadAssignment(tx, id)
  if (peek.replaces_id !== null) {
    const of = await loadAssignment(tx, peek.replaces_id, { lock: true })
    const change = await loadAssignment(tx, id, { lock: true })
    if (change.status !== 'waiting') return { id, status: change.status, assignmentId: of.id }
    if (!(await isAssignerOrAdmin(tx, caller, change)) && !(await isAssignerOrAdmin(tx, caller, of))) {
      throw problem(403, 'Not yours', 'Only the person who asked for this change, or an admin, can withdraw it.')
    }
    await closeChange(tx, change, 'deleted', ctx)
    await bumpVersion(tx, of.id, ctx)
    await audit(tx, caller, ctx, 'usage-assignment-deleted', id, {
      before: snapshot(change),
      after: { status: 'deleted' },
      context: { changeTo: of.id },
    })
    return { id, status: 'deleted' as const, assignmentId: of.id }
  }
  const a = await loadAssignment(tx, id, { lock: true })
  if (a.status === 'deleted') return { id, status: 'deleted' as const, assignmentId: id }
  await assertAssignerOrAdmin(tx, caller, a)
  const prevMembers = await memberIds(tx, id)
  await tx.execute(sql`
    UPDATE usage_assignment SET status = 'deleted', lapse_at = NULL, updated_at = ${ctx.at}::timestamptz,
           version = version + 1
     WHERE id = ${id}::uuid`)
  await syncAndResolve(tx, id, 'assignment-deleted', prevMembers)
  await clearWaiting(
    tx,
    id,
    a.shares.map((s) => s.project_id),
  )
  await clearConfirm(tx, id)
  const change = await openChangeOf(tx, id)
  if (change) await closeChange(tx, change, 'deleted', ctx)
  await audit(tx, caller, ctx, 'usage-assignment-deleted', id, {
    before: snapshot(a),
    after: { status: 'deleted' },
    context: { droppedChangeId: change?.id ?? null },
  })
  return { id, status: 'deleted' as const, assignmentId: id }
}

export const ASSIGNMENT_TIMERS_ACTOR = 'usage-assignments-worker'

export async function lapseAssignment(tx: Tx, id: string, at: string): Promise<boolean> {
  const [peek] = await tx.execute<{ replaces_id: string | null }>(sql`
    SELECT replaces_id::text AS replaces_id FROM usage_assignment WHERE id = ${id}::uuid`)
  if (!peek) return false
  if (peek.replaces_id !== null) await loadAssignment(tx, peek.replaces_id, { lock: true })
  const [due] = await tx.execute<{ due: boolean }>(sql`
    SELECT status = 'waiting' AND lapse_at IS NOT NULL AND lapse_at <= ${at}::timestamptz AS due
      FROM usage_assignment WHERE id = ${id}::uuid FOR UPDATE`)
  if (due?.due !== true) return false
  const a = await loadAssignment(tx, id)
  const ctx: Ctx = { at, ipAddress: null, userAgent: null }
  const projects = a.shares.map((s) => s.project_id)
  const facts = await projectFacts(tx, projects, at)
  const subject = a.replaces_id ?? id
  if (a.replaces_id !== null) {
    await closeChange(tx, a, 'lapsed', ctx)
    await bumpVersion(tx, a.replaces_id, ctx)
  } else {
    await tx.execute(sql`
      UPDATE usage_assignment SET status = 'lapsed', lapse_at = NULL, updated_at = ${at}::timestamptz,
             version = version + 1
       WHERE id = ${id}::uuid`)
    await syncAndResolve(tx, id, 'assignment-lapsed')
    await clearWaiting(tx, id, projects)
  }
  const names = a.shares.map((s) => facts.get(s.project_id)?.display_name ?? 'a project')
  await tellDecided(tx, a, {
    line: `No answer in ${LAPSE_AFTER_DAYS} days, so it lapsed: ${a.replaces_id ? 'change to ' : ''}${assignmentLine(names, a.from_day, a.to_day)}`,
    href: `/assignments?id=${subject}`,
  })
  const accepted = a.shares.filter((s) => s.accepted).map((s) => s.project_id)
  await recordAuditEvent(tx, {
    eventType: 'usage-assignment-lapsed',
    actorSystem: ASSIGNMENT_TIMERS_ACTOR,
    subjectKind: 'usage-assignment',
    subjectId: id,
    payload: {
      before: { status: 'waiting', accepted },
      after: { status: 'lapsed', accepted },
      context: { changeTo: a.replaces_id, notAnsweredBy: projects.filter((p) => !accepted.includes(p)) },
    },
  })
  return true
}

export async function confirmAssignment(tx: Tx, caller: Caller, id: string, ctx: Ctx) {
  const a = await loadAssignment(tx, id, { lock: true })
  if (a.status !== 'active' || a.to_day !== null) throw problem(409, 'Nothing to confirm', 'Only an open assignment asks to be confirmed.')
  if (!(await isAssignerOrAdmin(tx, caller, a))) {
    const { assignerActs } = await assignmentRecipients(tx, a)
    if (assignerActs || !(await coversAllTargets(tx, caller, id))) {
      throw problem(403, 'Not yours', 'Only the person who made this assignment, or an admin, can do this.')
    }
  }
  const due = addDays(dayOf(ctx.at), CONFIRM_EVERY_DAYS)
  await tx.execute(sql`UPDATE usage_assignment SET confirm_due = ${due}::date WHERE id = ${id}::uuid`)
  await clearConfirm(tx, id)
  await audit(tx, caller, ctx, 'usage-assignment-confirmed', id, {
    before: { confirmDue: a.confirm_due },
    after: { confirmDue: due },
    context: {},
  })
  return { id, confirmDue: due }
}

export async function leaveAssignment(tx: Tx, caller: Caller, id: string, ctx: Ctx) {
  const [m] = await tx.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM usage_assignment_member
                    WHERE assignment_id = ${id}::uuid AND teammate_id = ${caller.teammateId}::uuid) AS ok`)
  if (m?.ok !== true) throw problem(404, 'Assignment not found', 'This assignment does not cover you.')
  const left = await tx.execute<{ ok: number }>(sql`
    INSERT INTO usage_assignment_leave (assignment_id, teammate_id, left_at)
    VALUES (${id}::uuid, ${caller.teammateId}::uuid, ${ctx.at}::timestamptz)
    ON CONFLICT DO NOTHING
    RETURNING 1 AS ok`)
  if ([...left].length === 0) return { id, left: true }
  await tx.execute(sql`SELECT usage_resolve_person(${caller.teammateId}::uuid, ${'leave:' + id}, 'assignment-left')`)
  await audit(tx, caller, ctx, 'usage-assignment-left', id, {
    before: { left: false },
    after: { left: true },
    context: { teammateId: caller.teammateId },
  })
  return { id, left: true }
}

export async function setDefaultProject(tx: Tx, caller: Caller, body: DefaultProjectBody, ctx: Ctx) {
  const today = dayOf(ctx.at)
  if (body.tool !== '*') {
    const [k] = await tx.execute<{ ok: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM usage_tool WHERE tool = ${body.tool}) AS ok`)
    if (k?.ok !== true) throw problem(422, 'Unknown tool', 'That tool is not known.')
  }
  if (body.shares) {
    const facts = await projectFacts(
      tx,
      body.shares.map((s) => s.projectId),
      ctx.at,
    )
    for (const s of body.shares) {
      const p = facts.get(s.projectId)
      if (!p) throw problem(404, 'Project not found', 'One of the projects does not exist.', { projectId: s.projectId })
      const [u] = await tx.execute<{ ok: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1
            FROM (SELECT ${body.tool}::text AS slot
                  UNION
                  SELECT ut.tool FROM usage_tool ut WHERE ${body.tool} = '*') sl
           WHERE NOT isempty(usage_person_project_days(${caller.teammateId}::uuid, ${s.projectId}::uuid, sl.slot)
                             * datemultirange(daterange(${today}::date, NULL, '[)')))) AS ok`)
      if (u?.ok !== true) {
        throw problem(403, 'Not your project', 'You are not on one of these projects.', { projectId: s.projectId })
      }
      if (p.ended) throw problem(422, 'Project has ended', `${p.display_name} has ended.`, { projectId: s.projectId })
    }
    if (body.shares.length > 1) {
      const ids = body.shares.map((s) => s.projectId)
      const [c] = await tx.execute<{ ok: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1
            FROM (SELECT ${body.tool}::text AS slot
                  UNION
                  SELECT ut.tool FROM usage_tool ut WHERE ${body.tool} = '*') sl
           WHERE NOT isempty((
             SELECT range_intersect_agg(
                      usage_person_project_days(${caller.teammateId}::uuid, pid, sl.slot)
                      * datemultirange(daterange(${today}::date, NULL, '[)')))
               FROM unnest(${sql.param(ids)}::uuid[]) AS pid))) AS ok`)
      if (c?.ok !== true) {
        throw problem(
          422,
          'No day in common',
          'You are on these projects for different tools or days, so this split would never apply. Set a default for each tool instead.',
        )
      }
    }
  }
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('person-default:' || ${caller.teammateId}))`)
  const [was] = await tx.execute<{ from_day: string; shares: Array<{ projectId: string; pct: number }> | null }>(sql`
    SELECT d.from_day::text AS from_day,
           (SELECT jsonb_agg(jsonb_build_object('projectId', s.project_id, 'pct', s.pct) ORDER BY s.pct DESC, s.project_id)
              FROM person_default_share s WHERE s.default_id = d.id) AS shares
      FROM person_default_project d
     WHERE d.teammate_id = ${caller.teammateId}::uuid AND d.tool = ${body.tool}
       AND d.from_day <= ${today}::date AND (d.to_day IS NULL OR d.to_day >= ${today}::date)
     ORDER BY d.from_day DESC LIMIT 1`)
  await tx.execute(sql`
    DELETE FROM person_default_project
     WHERE teammate_id = ${caller.teammateId}::uuid AND tool = ${body.tool} AND from_day >= ${today}::date`)
  await tx.execute(sql`
    UPDATE person_default_project SET to_day = ${today}::date - 1
     WHERE teammate_id = ${caller.teammateId}::uuid AND tool = ${body.tool}
       AND (to_day IS NULL OR to_day >= ${today}::date)`)
  if (body.shares) {
    const [d] = await tx.execute<{ id: string }>(sql`
      INSERT INTO person_default_project (teammate_id, tool, from_day)
      VALUES (${caller.teammateId}::uuid, ${body.tool}, ${today}::date) RETURNING id::text AS id`)
    for (const s of body.shares) {
      await tx.execute(sql`
        INSERT INTO person_default_share (default_id, project_id, pct) VALUES (${d!.id}::uuid, ${s.projectId}::uuid, ${s.pct})`)
    }
  }
  await tx.execute(sql`SELECT usage_resolve_person(${caller.teammateId}::uuid, ${'default:' + caller.teammateId}, 'default-changed')`)
  await recordAuditEvent(tx, {
    eventType: body.shares ? 'usage-default-set' : 'usage-default-cleared',
    actorTeammateId: caller.teammateId,
    subjectKind: 'teammate',
    subjectId: caller.teammateId,
    payload: {
      before: was ? { shares: was.shares ?? [], fromDay: was.from_day } : null,
      after: body.shares ? { shares: body.shares, fromDay: today } : null,
      context: { tool: body.tool },
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  })
  return { tool: body.tool, fromDay: today, shares: body.shares }
}
