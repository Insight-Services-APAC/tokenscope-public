import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { toolLabel } from '#shared/usage/surface'
import { peopleCount } from '#shared/usage/assignment-label'
import {
  CONFIRM_EVERY_DAYS,
  LAPSE_AFTER_DAYS,
  type AssignmentPreview,
  type AssignmentShareView,
  type AssignmentView,
} from '#shared/schemas/usage-assignment'

export type BadgeKind = 'neutral' | 'harmony' | 'vision' | 'rag-green' | 'rag-amber' | 'rag-red' | 'outline'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const

function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

export function assignmentWhoOf(a: Pick<AssignmentView, 'units' | 'peopleCount'>): string {
  const parts: string[] = []
  if (a.units.length > 0) parts.push(`Everyone in ${listWords(a.units.map((u) => u.name))}`)
  if (a.peopleCount > 0) parts.push(`${a.peopleCount} named ${a.peopleCount === 1 ? 'person' : 'people'}`)
  return parts.join(' and ') || 'Nobody'
}

export function assignmentPeriod(fromDay: string, toDay: string | null): string {
  return toDay
    ? `${fmtUtcDay(fromDay, { year: fromDay.slice(0, 4) !== toDay.slice(0, 4) })} to ${fmtUtcDay(toDay, { year: true })}`
    : `from ${fmtUtcDay(fromDay, { year: true })}, no end date`
}

export function assignmentTools(tools: readonly string[] | null): string {
  return tools === null ? 'All tools' : listWords(tools.map(toolLabel))
}

export function countsTowards(shares: ReadonlyArray<Pick<AssignmentShareView, 'projectName' | 'pct'>>): string {
  if (shares.length === 1) return shares[0]!.projectName
  return shares.map((s) => `${s.projectName} ${s.pct}%`).join(', ')
}

export interface AssignmentState {
  key: 'waiting' | 'change-waiting' | 'active' | 'not-started' | 'ended' | 'project-ended' | 'declined' | 'lapsed'
  label: string
  kind: BadgeKind
  detail: string | null
}

export function assignmentState(a: AssignmentView, today: string, lapseText: string | null): AssignmentState {
  const waitingOn = a.shares.filter((s) => !s.accepted).map((s) => s.projectName)
  const asked =
    waitingOn.length > 0
      ? `Waiting for ${waitingOn.length === 1 ? `the manager of ${waitingOn[0]}` : `the managers of ${listWords(waitingOn)}`} to accept.`
      : 'Waiting to be accepted.'
  const lapses = lapseText ? ` It lapses on ${lapseText} if nobody does.` : ''
  if (a.status === 'waiting' && a.replacesId !== null) {
    return {
      key: 'change-waiting',
      label: 'Change waiting',
      kind: 'rag-amber',
      detail: `${asked} Until then the assignment counts as it was accepted.${lapses}`,
    }
  }
  if (a.status === 'waiting') {
    return { key: 'waiting', label: 'Waiting', kind: 'rag-amber', detail: `${asked} Nothing counts until then.${lapses}` }
  }
  if (a.status === 'declined') {
    return { key: 'declined', label: 'Declined', kind: 'rag-red', detail: 'It was declined, so nothing counts through it.' }
  }
  if (a.status === 'lapsed') {
    return {
      key: 'lapsed',
      label: 'Lapsed',
      kind: 'neutral',
      detail: `Nobody accepted it within ${LAPSE_AFTER_DAYS} days, so nothing counts through it.`,
    }
  }
  const ended = a.shares.filter((s) => s.projectEnded).map((s) => s.projectName)
  if (ended.length === a.shares.length && ended.length > 0) {
    return {
      key: 'project-ended',
      label: 'Project ended',
      kind: 'neutral',
      detail: `${listWords(ended)} ${ended.length === 1 ? 'has' : 'have'} ended. Usage up to the end stays counted there; later usage goes back to "not broken down yet".`,
    }
  }
  if (a.toDay !== null && a.toDay < today) {
    return {
      key: 'ended',
      label: 'Ended',
      kind: 'neutral',
      detail: `It ended on ${fmtUtcDay(a.toDay, { year: true })}. Usage up to then stays counted.`,
    }
  }
  if (a.fromDay > today) {
    return { key: 'not-started', label: 'Not started', kind: 'outline', detail: `It starts on ${fmtUtcDay(a.fromDay, { year: true })}.` }
  }
  return {
    key: 'active',
    label: 'Active',
    kind: 'rag-green',
    detail:
      ended.length > 0
        ? `${listWords(ended)} ${ended.length === 1 ? 'has' : 'have'} ended: that share stops counting from the project's end.`
        : null,
  }
}

export interface AssignmentFlag {
  key: 'updating' | 'change' | 'assigner-gone' | 'confirm'
  text: string
}

export function assignmentFlags(a: AssignmentView): AssignmentFlag[] {
  const flags: AssignmentFlag[] = []
  if (a.updating) {
    const d = a.updating.daysLeft
    flags.push({
      key: 'updating',
      text: `Updating: ${d.toLocaleString('en-US')} ${d === 1 ? 'day' : 'days'} of usage still to count. Figures that include it say so until it is done.`,
    })
  }
  if (a.changeId !== null) flags.push({ key: 'change', text: 'A change to it is waiting to be accepted.' })
  if (!a.createdBy.active) {
    flags.push({
      key: 'assigner-gone',
      text: `${a.createdBy.name}, who made it, is no longer active. People with authority over everyone it covers are asked about it instead.`,
    })
  }
  if (a.confirmDue !== null && a.status === 'active' && a.toDay === null) {
    flags.push({
      key: 'confirm',
      text: `It has no end date, so it is confirmed every ${CONFIRM_EVERY_DAYS} days. Next by ${fmtUtcDay(a.confirmDue, { year: true })}.`,
    })
  }
  return flags
}

function lastDayOfMonth(day: string): string {
  const [y, m] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))]
  return `${day.slice(0, 8)}${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`
}

export function estimatePeriodWords(fromDay: string, toDay: string | null, today: string): string | null {
  const last = toDay !== null && toDay < today ? toDay : today
  if (fromDay > last) return null
  const wholeStart = fromDay.endsWith('-01')
  const wholeEnd = last === lastDayOfMonth(last) || (last === today && (toDay === null || toDay >= lastDayOfMonth(today)))
  if (wholeStart && wholeEnd) {
    const months: string[] = []
    let y = Number(fromDay.slice(0, 4))
    let m = Number(fromDay.slice(5, 7))
    const endY = Number(last.slice(0, 4))
    const endM = Number(last.slice(5, 7))
    while ((y < endY || (y === endY && m <= endM)) && months.length <= 3) {
      months.push(`${MONTHS[m - 1]}${y !== endY ? ` ${y}` : ''}`)
      m += 1
      if (m > 12) { m = 1; y += 1 }
    }
    if (months.length <= 3) return `${listWords(months)} usage`
  }
  return `usage from ${fmtUtcDay(fromDay, { year: fromDay.slice(0, 4) !== last.slice(0, 4) })} to ${fmtUtcDay(last, { year: true })}`
}

export interface EstimateText {
  headline: string
  lines: Array<{ key: string; text: string; warn?: boolean }>
}

function monthWords(ym: string): string {
  return `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`
}

export function estimateText(
  p: AssignmentPreview,
  o: {
    names: ReadonlyMap<string, string>
    fromDay: string
    toDay: string | null
    today: string
    asOfText: string
    stored?: 'counting' | 'waiting'
  },
): EstimateText {
  const counting = o.stored === 'counting'
  const name = (id: string) => o.names.get(id) ?? 'the project'
  const lines: EstimateText['lines'] = []
  const covers = `It covers ${peopleCount(p.coveredCount)} today.`
  let headline: string
  if (p.coveredCount === 0) {
    headline = 'Nobody is covered by this selection today.'
  } else if (!p.amountsShown || p.wouldCount === null) {
    headline =
      p.outsideAuthority > 0
        ? `${covers} Amounts are not shown: ${peopleCount(p.outsideAuthority)} in it ${p.outsideAuthority === 1 ? 'is' : 'are'} outside your authority.`
        : `${covers} Amounts are not shown for small groups.`
  } else if (estimatePeriodWords(o.fromDay, o.toDay, o.today) === null) {
    headline = `Nothing counts yet: it starts on ${fmtUtcDay(o.fromDay, { year: true })}. ${covers}`
  } else {
    const period = estimatePeriodWords(o.fromDay, o.toDay, o.today)
    const total = p.wouldCount.reduce((t, w) => t + w.usd, 0)
    const towards =
      p.wouldCount.length === 1
        ? name(p.wouldCount[0]!.projectId)
        : listWords(p.wouldCount.map((w) => `${name(w.projectId)} (${fmtUsd(w.usd, { whole: true })})`))
    headline = `About ${fmtUsd(total, { whole: true })} of ${period} ${counting ? 'counts' : 'would count'} towards ${towards} (as of ${o.asOfText}). ${covers}`
    const stays = (
      [
        [p.staysTagged ?? 0, 'where people tagged it'],
        [p.staysDefault ?? 0, 'with their own defaults'],
        [p.staysAssigned ?? 0, 'with an assignment nearer to the person'],
      ] as Array<[number, string]>
    ).filter(([usd]) => usd > 0)
    if (stays.length > 0) {
      lines.push({
        key: 'stays',
        text: `${listWords(stays.map(([usd, where], i) => `${fmtUsd(usd, { whole: true })}${i === 0 ? ' stays' : ''} ${where}`))}.`,
      })
    }
    if ((p.frozen ?? 0) > 0) {
      lines.push({
        key: 'frozen',
        text: `${fmtUsd(p.frozen, { whole: true })} is on a project that has ended and stays there: it cannot move.`,
      })
    }
    for (const b of p.budget) {
      if (b.budgetUsd <= 0) continue
      const pct = Math.round((b.afterUsd / b.budgetUsd) * 100)
      const which = p.budget.length === 1 && p.wouldCount.length === 1 ? 'the project' : name(b.projectId)
      lines.push({
        key: `budget:${b.projectId}`,
        text: counting
          ? `With it, ${which} is at ${pct}% of its budget this month.`
          : `This takes ${which} to ${pct}% of its budget this month.`,
        warn: pct >= 100,
      })
    }
    if (p.noPriceTools.length > 0) {
      lines.push({
        key: 'no-price',
        text: `${listWords(p.noPriceTools.map(toolLabel))} ${p.noPriceTools.length === 1 ? 'has' : 'have'} no price set, so that usage adds no dollars here. It counts all the same.`,
      })
    }
  }
  if (p.closedMonths.length > 0) {
    lines.push({
      key: 'closed',
      text: `It changes ${p.closedMonths.length === 1 ? 'a month that is' : 'months that are'} already closed: ${listWords(p.closedMonths.map(monthWords))}. Each shows the difference on its snapshot.`,
      warn: true,
    })
  }
  if (p.needsAcceptance.length > 0 && !o.stored) {
    lines.push({
      key: 'acceptance',
      text: `You do not run ${listWords(p.needsAcceptance.map(name))}, so ${p.needsAcceptance.length === 1 ? 'its manager is' : 'their managers are'} asked to accept first. Nothing counts until then, and the request lapses after ${LAPSE_AFTER_DAYS} days.`,
    })
  }
  return { headline, lines }
}

export function splitProblem(shares: ReadonlyArray<{ projectId: string | null; pct: number }>): string | null {
  if (shares.some((s) => s.projectId === null)) return 'Pick a project for every line.'
  if (new Set(shares.map((s) => s.projectId)).size !== shares.length) return 'Each project can appear once.'
  if (shares.some((s) => !Number.isInteger(s.pct) || s.pct < 1 || s.pct > 100)) return 'Each share is a whole percent from 1 to 100.'
  const sum = shares.reduce((t, s) => t + s.pct, 0)
  if (sum !== 100) return `The shares add to ${sum}%. They must add to 100%.`
  return null
}
