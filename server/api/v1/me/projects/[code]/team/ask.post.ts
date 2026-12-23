import { createError, defineEventHandler, getHeader, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { isProjectAdmin } from '../../../../../../auth/project-authority'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { notify } from '../../../../../../alerts'
import { recordAuditEvent } from '../../../../../../db/audit'
import { batchedReads } from '../../../../../../db/batched-reads'
import { withRequestRls } from '../../../../../../db/request-rls'
import { memberCanDecide } from '../../../../../../projects/outlook-load'
import { usdWords } from '../../../../../../projects/outlook'
import { compareWindows, loadTeamChange } from '../../../../../../projects/team-change'
import { requireProjectMembership } from '../../../../../../usage/consumption'
import { ONE_PROJECT_PAGE } from '../../../../../../usage/complete-spend'
import { resolveProjectOwnGate } from '../../../../../../usage/rollup-gate'
import { resolveReportWindow } from '../../../../../../reporting/params'
import { MONTH_REGEX } from '../../../../../../utils/period'
import { clientAddress } from '../../../../../../utils/client-address'
import { requestClock } from '../../../../../../utils/request-clock'
import { readValidated } from '../../../../../../utils/validated-body'
import { dayRangeWords } from '../../../../../../../shared/agent-cost/incomplete-words'
import { shiftUtcDay } from '../../../../../../../shared/reports/clock'

const Body = z.object({
  teammate_id: z.string().uuid(),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

const notFound = () =>
  createError({
    statusCode: 404,
    statusMessage: 'Project not found',
    data: { type: 'https://tokenscope.example.com/errors/not-found', title: 'Project not found', status: 404, detail: 'No project with this code among your current memberships.' },
  })

const range = (w: { startIso: string; endIso: string }): string =>
  dayRangeWords(w.startIso.slice(0, 10), shiftUtcDay(w.endIso.slice(0, 10), -1))

// why(rbac): a manager of the project who is a member, so the one who may already read per-person figures here; the person, the window and every figure are read on the server and only the person's id comes from the request.
export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const code = z.string().min(1).max(120).safeParse(getRouterParam(event, 'code'))
  if (!code.success) throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  const body = await readValidated(event, Body)
  const clock = requestClock(event)
  const win = resolveReportWindow(body, { now: new Date(clock.now) })

  return await withRequestRls(event, async (rtx) => {
    const tx = batchedReads(rtx)
    const project = await requireProjectMembership(tx, session.teammateId, code.data)
    if (!project) throw notFound()
    if (project.access !== 'member') throw createError({ statusCode: 403, statusMessage: 'Forbidden' })
    const canAsk = await memberCanDecide(session.teammateId, isProjectAdmin(session, project.region_id), clock.now)(tx, project.id)
    if (!canAsk) throw createError({ statusCode: 403, statusMessage: 'Forbidden' })
    if (body.teammate_id === session.teammateId) throw createError({ statusCode: 400, statusMessage: 'You cannot ask yourself about your own usage.' })

    const [person] = [
      ...(await tx.execute<{ name: string; signed_in: boolean }>(sql`
        SELECT COALESCE(NULLIF(t.display_name, ''), t.email) AS name, (t.signed_in_at IS NOT NULL) AS signed_in
          FROM teammate t
         WHERE t.id = ${body.teammate_id}::uuid AND t.is_active
           AND EXISTS (SELECT 1 FROM project_assignment pa WHERE pa.project_id = ${project.id}::uuid AND pa.teammate_id = t.id)`)),
    ]
    if (!person) throw createError({ statusCode: 404, statusMessage: 'Person not found' })
    if (!person.signed_in) {
      throw createError({ statusCode: 422, statusMessage: `${person.name} has never signed in to TokenScope, so nothing can be sent to them yet.` })
    }

    const cmp = compareWindows(win, clock.settledThrough)
    if (!cmp) {
      throw createError({ statusCode: 422, statusMessage: 'Usage is compared month against month: open a month with at least one settled day to ask about a change.' })
    }
    const own = await resolveProjectOwnGate(tx, clock.now, project.id, [cmp.current.startIso, cmp.previous.startIso])
    const { change } = await loadTeamChange(tx, project.id, win, clock.settledThrough, { ...ONE_PROJECT_PAGE, own })
    const figure = change.members[body.teammate_id]
    if (figure?.incomplete) {
      throw createError({ statusCode: 422, statusMessage: `Some of ${person.name}'s usage has no price yet, so a change can't be told and there is nothing to ask about.` })
    }
    if (!figure || !(Number(figure.change_usd) > 0)) {
      throw createError({ statusCode: 422, statusMessage: `${person.name}'s usage did not rise against the earlier window, so there is nothing to ask about.` })
    }

    const sender = session.displayName || session.email
    const rise = figure.change_pct === null ? 'up' : `up ${Math.round(figure.change_pct)}%`
    const r = await notify(tx, 'sent-to-you', body.teammate_id, `ask-person:${project.id}:${clock.today}`, {
      line: `${sender} asks you about your AI use on ${project.display_name}: ${usdWords(Number(figure.current_usd))} over ${range(cmp.current)}, ${rise} from ${usdWords(Number(figure.previous_usd))} over ${range(cmp.previous)}.`,
      href: `/projects/${encodeURIComponent(project.code)}`,
      sentByName: sender,
      sentById: session.teammateId,
      aboutKind: 'project-team-change',
      aboutSubject: project.id,
      canOpen: true,
    })
    await recordAuditEvent(tx as never, {
      eventType: 'project-asked-member',
      actorTeammateId: session.teammateId,
      subjectKind: 'project',
      subjectId: project.id,
      payload: { teammate_id: body.teammate_id, created: r.created, from: cmp.current.startIso.slice(0, 10), days: cmp.days },
      ipAddress: clientAddress(event) ?? null,
      userAgent: getHeader(event, 'user-agent') ?? null,
    })
    return { sent: true, created: r.created, alreadyAsked: !r.created, name: person.name }
  })
})
