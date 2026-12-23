import type { ProjectOutlookResponse } from '../schemas/project-outlook'
import { monthLongWords } from '../format/month-words'
import { dateTimeFormat } from '../format/date-time-format'
import { codexLowerBoundUsd } from '../usage/openai-surface'
import { isSpendFloor } from './spend-floor'

export type HeadlineFacts = Pick<
  ProjectOutlookResponse,
  'used_usd' | 'budget_usd' | 'forecast_end_usd' | 'dollars_incomplete' | 'incomplete_reasons' | 'lower_bound'
> & {
  frame: Pick<ProjectOutlookResponse['frame'], 'kind' | 'from' | 'to' | 'today' | 'since_label' | 'closed_month'>
  project: Pick<ProjectOutlookResponse['project'], 'ended'>
}

export interface OutlookHeadline {
  text: string
  over: boolean
  noBudget: boolean
}

const usd = (n: number): string => {
  const whole = Number.isInteger(Math.round(n * 100) / 100)
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`
}
const spent = (n: number): string => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
// why(invariant): a forecast is an estimate, so from $100 it is said in whole dollars.
const about = (n: number): string => (n >= 100 ? `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : usd(n))

function outlookPeriodWords(f: HeadlineFacts['frame']): string {
  if (f.kind === 'project' && !f.closed_month) return f.since_label
  const day = f.closed_month ?? f.from
  return `in ${monthLongWords(day, day.slice(0, 4) !== f.today.slice(0, 4))}`
}

const dayWords = (day: string): string =>
  dateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))

// why(invariant): an incomplete or unpriced total is a floor: it says "at least", is never "over" unless the floor itself is, and carries no forecast.
export function outlookHeadline(o: HeadlineFacts): OutlookHeadline {
  const incomplete = !!o.dollars_incomplete || (o.incomplete_reasons?.length ?? 0) > 0
  const floor = isSpendFloor(o)
  const used = floor ? codexLowerBoundUsd(Number(o.used_usd)) : Number(o.used_usd)
  const budget = Number(o.budget_usd ?? 0)
  const when = outlookPeriodWords(o.frame)
  const noBudget = !(budget > 0)
  if (floor && used === 0) {
    const tail = noBudget ? 'No budget is set.' : `The budget is ${usd(budget)}.`
    return { text: `The cost ${when} is unknown: ${incomplete ? 'the total is incomplete' : 'the usage has no price yet'}. ${tail}`, over: false, noBudget }
  }
  const amount = floor ? `At least ${spent(used)}` : spent(used)
  if (noBudget) return { text: `${amount} used ${when}. No budget is set.`, over: false, noBudget }
  const lead = `${amount} of ${usd(budget)} used${o.frame.closed_month || o.frame.kind === 'project' ? ` ${when}` : ''}.`
  const over = Math.round(used * 100) - Math.round(budget * 100)
  if (over > 0) return { text: `${lead} That's ${floor ? 'at least ' : ''}${usd(over / 100)} over.`, over: true, noBudget }
  if (incomplete) return { text: `${lead} The total is incomplete, so there is no forecast.`, over: false, noBudget }
  if (o.project.ended && !o.frame.closed_month) return { text: `${lead} The project ended on ${dayWords(o.frame.to)}.`, over: false, noBudget }
  if (o.forecast_end_usd === null) return { text: lead, over: false, noBudget }
  const end = Number(o.forecast_end_usd)
  const what = o.frame.kind === 'project' ? 'the project' : monthLongWords(o.frame.from)
  const past = end > budget ? `, ${about(end - budget)} over` : ''
  return { text: `${lead} At this pace, ${what} ends at ${about(end)}${past}.`, over: false, noBudget }
}
