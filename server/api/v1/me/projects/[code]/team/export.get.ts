import { createError, defineEventHandler, getRouterParam, getValidatedQuery, setHeader } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { withRequestRls } from '../../../../../../db/request-rls'
import { requireProjectMembership } from '../../../../../../usage/consumption'
import { projectAssignedLines } from '../../../../../../assignments/read'
import { peopleGrant } from '../../../../../../assignments/http'
import { assignmentWho, peopleCount } from '../../../../../../../shared/usage/assignment-label'
import {
  ONE_PROJECT_PAGE,
  completeProjectPeople,
  projectAssignedFreshness,
  type ProjectAssignedFreshness,
  type SpendWindow,
} from '../../../../../../usage/complete-spend'
import { resolveReportWindow } from '../../../../../../reporting/params'
import { csvEscape } from '../../../../../../utils/csv-escape'
import { MONTH_REGEX } from '../../../../../../utils/period'
import { requestClock } from '../../../../../../utils/request-clock'
import { resolveProjectOwnGate } from '../../../../../../usage/rollup-gate'
import { parseSpendLens } from '../../../../../../../shared/usage/lens'
import { assignedFreshnessText } from '../../../../../../../shared/usage/assigned-freshness'
import { fetchProjectChargebackContributors } from '../../../../../../reporting/project-chargeback'
import { statedAmount } from '../../../../../../../shared/projects/people-list'
import { UNPRICED_USAGE_NOTE } from '../../../../../../../shared/usage/openai-surface'

const ExportWindowQuery = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  lane: z.unknown().optional(),
})

// why(rbac): non-members, observers and cou-owners all get this 404, so the CSV never names people the page hides.
const NOT_FOUND = {
  statusCode: 404,
  statusMessage: 'Project not found',
  data: {
    type: 'https://tokenscope.example.com/errors/not-found',
    title: 'Project not found',
    status: 404,
    detail: 'No project with this code among your current memberships.',
  },
} as const

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const codeParsed = z
    .string()
    .min(1)
    .max(120)
    .safeParse(getRouterParam(event, 'code'))
  if (!codeParsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid project code' })
  }
  const query = await getValidatedQuery(event, (d) => ExportWindowQuery.parse(d))
  const lane = parseSpendLens(query.lane)
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })
  const window: SpendWindow = { startIso: win.startIso, endIso: win.endIso }

  return await withRequestRls(event, async (tx) => {
    const project = await requireProjectMembership(tx, session.teammateId, codeParsed.data)
    if (!project || project.access !== 'member') {
      throw createError(NOT_FOUND)
    }

    const windowStamp = win.monthStr ?? `${win.from}_${win.to}`
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'x-spend-lane', lane)

    if (lane === 'chargeback') {
      const rows = await fetchProjectChargebackContributors(tx, project.id, window)
      const cbTotal = rows.reduce((a, r) => a + Number(r.usd), 0)
      setHeader(
        event,
        'content-disposition',
        `attachment; filename="tokenscope-project-${project.code}-team-chargeback-${windowStamp}.csv"`,
      )
      return (
        [
          'member,email,charge_usd,share_pct',
          ...rows.map((r) =>
            [
              csvEscape(r.label),
              csvEscape(r.email),
              Number(r.usd).toFixed(2),
              cbTotal > 0 ? ((Number(r.usd) / cbTotal) * 100).toFixed(1) : '0.0',
            ].join(','),
          ),
        ].join('\n') + '\n'
      )
    }

    const own = await resolveProjectOwnGate(tx, clock.now, project.id, [window.startIso])
    const [people, freshness] = await Promise.all([
      completeProjectPeople(tx, project.id, window, { ...ONE_PROJECT_PAGE, own }),
      projectAssignedFreshness(tx, project.id, window),
    ])
    const members = people.members
    const asOf = assignedAsOfNote(freshness)
    const { lines: assigned, other } = await projectAssignedLines(tx, people.assigned, clock.today, () =>
      peopleGrant(event, tx, session),
    )
    interface AssignedRow { label: string; costUsd: number; tokens: number; lastEvent: string | null; unpriced: boolean }
    const latest = (ls: ReadonlyArray<{ lastEvent: string | null }>) =>
      ls.reduce<string | null>((a, l) => (l.lastEvent && (!a || l.lastEvent > a) ? l.lastEvent : a), null)
    const count = (n: number) => (n === 1 ? '1 assignment' : `${n} assignments`)
    const assignedUsd = assigned.reduce((a, l) => a + l.costUsd, 0)
    const shown = assigned.filter((l) => l.amountShown)
    const assignedRows: AssignedRow[] =
      assigned.length === 0
        ? []
        : shown.length === assigned.length || other
          ? [
              ...shown.map((l) => ({
                label: `Assigned: ${assignmentWho(l.units, l.namedCount)} (${peopleCount(l.people)})${asOf}`,
                costUsd: l.costUsd,
                tokens: l.tokens,
                lastEvent: l.lastEvent,
                unpriced: l.unpriced === true,
              })),
              ...(other
                ? [
                    {
                      label: `Assigned: other assignments (${count(other.assignments)})${asOf}`,
                      costUsd: other.costUsd,
                      tokens: other.tokens,
                      lastEvent: other.lastEvent,
                      unpriced: other.unpriced === true,
                    },
                  ]
                : []),
            ]
          : [
              {
                label: `Assigned usage (${count(assigned.length)})${asOf}`,
                costUsd: assignedUsd,
                tokens: assigned.reduce((a, l) => a + l.tokens, 0),
                lastEvent: latest(assigned),
                unpriced: assigned.some((l) => l.unpriced),
              },
            ]
    const total = members.reduce((a, m) => a + m.costUsd, 0) + assignedUsd
    // why(invariant): the close-out CSV's rule: with a price missing anywhere there is no share, a floor is rounded down, and a floor of 0.00 is an empty cell.
    const noShares = members.some((m) => m.unpriced) || assignedRows.some((r) => r.unpriced)
    const share = (usd: number) => (noShares ? '' : total > 0 ? ((usd / total) * 100).toFixed(1) : '0.0')
    const floors: string[] = []
    const underCent: string[] = []
    const cost = (name: string, usd: number, unpriced: boolean | undefined) => {
      const stated = statedAmount({ usd, unpriced }).cost_usd
      if (unpriced) floors.push(name)
      else if (usd > 0 && Number(stated) === 0) underCent.push(name)
      return unpriced && Number(stated) === 0 ? '' : stated
    }
    const note = (text: string) => [csvEscape(text), '', '', '', '', '', '', ''].join(',')

    const rowLines = [
      ...members.map((m) =>
        [
          csvEscape(m.displayName ?? m.email),
          csvEscape(m.email),
          cost(m.displayName ?? m.email, m.costUsd, m.unpriced),
          String(m.tokens),
          String(m.activeDays),
          m.unpriced ? '' : m.activeDays > 0 ? (m.costUsd / m.activeDays).toFixed(2) : '0.00',
          share(m.costUsd),
          csvEscape(m.lastEvent ?? ''),
        ].join(','),
      ),
      ...assignedRows.map((r) =>
        [
          csvEscape(r.label),
          '',
          cost(r.label, r.costUsd, r.unpriced),
          String(r.tokens),
          '',
          '',
          share(r.costUsd),
          csvEscape(r.lastEvent ? new Date(r.lastEvent).toISOString().slice(0, 10) : ''),
        ].join(','),
      ),
    ]
    const csvLines = [
      'member,email,cost_usd,tokens,active_days,cost_per_active_day,share_pct,last_activity',
      ...rowLines,
      ...(assignedRows.length === 0 && freshness && freshness.state !== 'current' ? [note(`Assigned usage${asOf}`)] : []),
      ...(floors.length > 0 ? [note(`Lower bounds, or empty when nothing is known (${UNPRICED_USAGE_NOTE}): ${floors.join('; ')}`)] : []),
      ...(underCent.length > 0 ? [note(`Under one cent, shown as 0.00: ${underCent.join('; ')}`)] : []),
      ...(noShares ? [note('No shares are given, because some usage has no price')] : []),
    ]

    setHeader(
      event,
      'content-disposition',
      `attachment; filename="tokenscope-project-${project.code}-team-${windowStamp}.csv"`,
    )
    return csvLines.join('\n') + '\n'
  }, { isolationLevel: 'repeatable read' })
})

function assignedAsOfNote(f: ProjectAssignedFreshness | null): string {
  if (!f) return ''
  const at = f.asOf ? `${f.asOf.slice(0, 16).replace('T', ' ')} UTC` : null
  const text = assignedFreshnessText(f.state, at, 'assigned')
  return text ? `; ${text}` : ''
}
