// why(rbac): both actions are inbox notices from the person pressing the button, sent through the alert module; the unit, the people and the managers are all read on the server and never taken from the request.
// why(invariant): a reminder goes only when someone presses it, to each person at most once a day, because the notice key carries the UTC day and the module keeps one live notice per key.
import { createError, getHeader, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Session } from '../utils/auth'
import { notifyMany } from '../alerts'
import { recordAuditEvent } from '../db/audit'
import { clientAddress } from '../utils/client-address'
import { isPlatformAdmin } from '../../shared/auth/roles'
import { isProjectAdmin } from '../auth/project-authority'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import {
  MAX_REMINDERS_PER_PRESS,
  LIVE_TOTAL_BASIS,
  managerAskState,
  type AskManagerResult,
  type ReminderResult,
} from '../../shared/ai-budget/unit-opening'
import { rollupLive } from '../usage/m365-lane'
import { placedInUnit } from './usage-lane'
import { calendarMonthWindow } from '../utils/period'
import { completeProjectSpend } from '../usage/complete-spend'
import { fetchAgentTotalsForProjects } from '../agent-cost/project-agent-totals'
import { projectMonthBudget, utcMonthStartOf } from '../projects/pool-month'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const NOT_FOUND = { statusCode: 404, statusMessage: 'Not found' }

export type UnitActor = 'owner' | 'region-admin' | 'platform-admin'

// why(rbac): an owner of this unit, an admin of the unit's own region, or a platform admin; a finance or region-report grant alone reads the screen and cannot send.
export async function unitActor(tx: Tx, session: Pick<Session, 'teammateId' | 'role' | 'regionId'>, unit: { id: string; regionId: string }): Promise<UnitActor | null> {
  if (isPlatformAdmin(session.role)) return 'platform-admin'
  const [row] = [
    ...(await tx.execute<{ owner: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
                      WHERE bu.is_cost_owning_unit AND bu.retired_at IS NULL AND co.org_unit_id = ${unit.id}::uuid AND co.teammate_id = ${session.teammateId}::uuid AND co.revoked_at IS NULL) AS owner`)),
  ]
  if (row?.owner) return 'owner'
  if (session.role === 'admin' && session.regionId === unit.regionId) return 'region-admin'
  return null
}

export function requireActor(actor: UnitActor | null): UnitActor {
  if (!actor) throw createError({ statusCode: 403, statusMessage: 'Forbidden' })
  return actor
}

// why(rbac): the project page's own rule (a current member, an owner of the project's lead unit, or an admin of its region, any region for a platform admin); a notice about a project is sent only by someone who could already open it.
export async function visibleProjectIds(
  tx: Tx,
  session: Pick<Session, 'teammateId' | 'role' | 'regionId'>,
  projectIds: readonly string[],
  at: string,
): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set()
  const rows = await tx.execute<{ id: string; region_id: string; seen: boolean }>(sql`
    SELECT p.id::text AS id, p.region_id::text AS region_id,
           (EXISTS (SELECT 1 FROM project_assignment pa
                     WHERE pa.project_id = p.id AND pa.teammate_id = ${session.teammateId}::uuid AND pa.effective @> ${at}::timestamptz)
            OR EXISTS (SELECT 1 FROM cou_owner co JOIN org_unit bu ON bu.id = co.org_unit_id
                        WHERE bu.is_cost_owning_unit AND bu.retired_at IS NULL AND co.org_unit_id = p.cost_owning_unit_id AND co.teammate_id = ${session.teammateId}::uuid AND co.revoked_at IS NULL)) AS seen
      FROM project p WHERE p.id = ANY(${sql.param([...projectIds])}::uuid[])`)
  return new Set([...rows].filter((r) => r.seen || isProjectAdmin(session, r.region_id)).map((r) => r.id))
}

function senderName(session: Session): string {
  return session.displayName || session.email
}

async function audit(event: H3Event, tx: Tx, session: Session, eventType: string, unitId: string, payload: Record<string, unknown>): Promise<void> {
  await recordAuditEvent(tx, {
    eventType,
    actorTeammateId: session.teammateId,
    subjectKind: 'org_unit',
    subjectId: unitId,
    payload,
    ipAddress: clientAddress(event) ?? null,
    userAgent: getHeader(event, 'user-agent') ?? null,
  })
}

interface ProjectFacts {
  id: string
  code: string
  name: string
  budget: string | null
  managers: { id: string; name: string }[] | null
}

export async function askManager(
  event: H3Event,
  tx: Tx,
  a: { session: Session; unit: { id: string; regionId: string }; projectId: string; clock: ServerClock },
): Promise<AskManagerResult> {
  const { session, unit, projectId, clock } = a
  requireActor(await unitActor(tx, session, unit))
  // why(rbac): the project must be led by this unit; a project of another unit answers 404 like a missing one.
  const [p] = [
    ...(await tx.execute<ProjectFacts & Record<string, unknown>>(sql`
      SELECT p.id::text AS id, p.code, p.display_name AS name,
             ${projectMonthBudget(sql`p.id`, utcMonthStartOf(sql`${clock.now}::timestamptz`))}::text AS budget,
             (SELECT jsonb_agg(jsonb_build_object('id', mt.id, 'name', COALESCE(NULLIF(mt.display_name, ''), mt.email)) ORDER BY lower(pa.effective), mt.id)
                FROM project_assignment pa JOIN teammate mt ON mt.id = pa.teammate_id
               WHERE pa.project_id = p.id AND pa.role = 'manager' AND pa.effective @> ${clock.now}::timestamptz
                 AND mt.is_active AND mt.signed_in_at IS NOT NULL) AS managers
        FROM project p
       WHERE p.id = ${projectId}::uuid AND p.cost_owning_unit_id = ${unit.id}::uuid`)),
  ]
  if (!p) throw createError(NOT_FOUND)
  if (!(await visibleProjectIds(tx, session, [p.id], clock.now)).has(p.id)) throw createError(NOT_FOUND)
  const managers = p.managers ?? []
  if (managers.length === 0) return { asked: 0, alreadyAsked: 0, noManager: true }

  const budget = p.budget === null ? null : Number(p.budget)
  // why(invariant): a notice to a person is sent from the live month total, as the budget alert reads it (completeProjectSpend plus the agents' run cost, never the rollup); the Needs card reads the same live total, and the notice names that basis.
  const total = (await completeProjectSpend(tx, calendarMonthWindow(new Date(clock.now)), { projectIds: [projectId] })).get(projectId)
  const agents = (await fetchAgentTotalsForProjects(tx, [projectId], `${clock.today.slice(0, 7)}-01`, clock.today, clock.settledThrough)).get(projectId)
  const state = managerAskState({
    budgetUsd: budget,
    spentUsd: (total?.costUsd ?? 0) + (agents?.costUsd ?? 0),
    unpricedMonths: total?.m365?.unpricedMonths,
    agentIncomplete: agents?.incomplete,
  })
  const sender = senderName(session)
  const r = await notifyMany(tx, 'sent-to-you', managers.map((m) => m.id), `ask-manager:${p.id}`, {
    line: `${sender} asks you about ${p.name}: ${state}. ${LIVE_TOTAL_BASIS} You can top it up or slow it down.`,
    href: `/projects/${encodeURIComponent(p.code)}`,
    sentByName: sender,
    sentById: session.teammateId,
    aboutKind: 'unit-ask-manager',
    aboutSubject: p.id,
    canOpen: true,
  })
  const asked = r.created
  const alreadyAsked = r.existing
  await audit(event, tx, session, 'unit-asked-project-manager', unit.id, { project_id: p.id, asked, already_asked: alreadyAsked })
  return { asked, alreadyAsked, noManager: false }
}

export async function remindUntagged(
  event: H3Event,
  tx: Tx,
  a: { session: Session; unit: { id: string; regionId: string }; clock: ServerClock },
): Promise<ReminderResult> {
  const { session, unit, clock } = a
  requireActor(await unitActor(tx, session, unit))
  const cur = clock.today.slice(0, 7)
  const to = shiftUtcDay(clock.settledThrough, 1)
  // why(invariant): one live reminder per person of any day (the inbox keeps one live item per kind), and the day in the key keeps a second press the same day from sending again; both count as already reminded.
  // why(invariant): two presses must not both see "no live reminder" and each insert one (the day in the key differs across midnight), so presses queue on one transaction lock before the read; it is released at commit.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('tagging-reminder', 0))`)
  const [found] = [
    ...(await tx.execute<{ fresh: string[] | null; reminded: number }>(sql`
      WITH untagged AS (
        SELECT t.id, SUM(r.cost_usd) AS usd
          FROM ${rollupLive} r ${placedInUnit(unit.id)}
         WHERE r.day >= ${`${cur}-01`}::date AND r.day < ${to}::date AND r.tool <> ${M365_COPILOT_TOOL}
           AND r.project_id IS NULL AND r.usage_provenance <> 'provider-usage'
           AND t.signed_in_at IS NOT NULL AND t.is_active AND t.id <> ${session.teammateId}::uuid
         GROUP BY t.id HAVING SUM(r.cost_usd) > 0
      ), flagged AS (
        SELECT u.id, u.usd,
               EXISTS (SELECT 1 FROM alert_notice n
                        WHERE n.kind = 'sent-to-you' AND n.teammate_id = u.id AND n.gone_at IS NULL
                          AND n.subject_key LIKE 'tagging-reminder:%') AS reminded
          FROM untagged u
      )
      SELECT (array_agg(id::text ORDER BY usd DESC, id) FILTER (WHERE NOT reminded)) AS fresh,
             (count(*) FILTER (WHERE reminded))::int AS reminded
        FROM flagged`)),
  ]
  const fresh = found?.fresh ?? []
  const people = fresh.slice(0, MAX_REMINDERS_PER_PRESS)
  const sender = senderName(session)
  const r = await notifyMany(tx, 'sent-to-you', people, `tagging-reminder:${clock.today}`, {
    line: `${sender} asks you to put your AI work on a project. Some of your work this month is on no project.`,
    href: '/?sort=project',
    sentByName: sender,
    sentById: session.teammateId,
    aboutKind: 'unit-tagging-reminder',
    aboutSubject: unit.id,
    canOpen: true,
  })
  const sent = r.created
  const alreadyToday = (found?.reminded ?? 0) + r.existing
  const more = fresh.length - people.length
  await audit(event, tx, session, 'unit-tagging-reminder-sent', unit.id, { sent, already_today: alreadyToday, more })
  return { sent, alreadyToday, more }
}
