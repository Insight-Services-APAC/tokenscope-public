import { ALERT_MENU_PAGES, type AlertListLine, type AlertMenu } from '../../../shared/alerts/menus'
import { stopWhatLabel, type StopWhat } from '../../../shared/alerts/mail'
import type { FigureProject, ReaderFigures } from './figures'

export interface ComposedMail {
  subject: string
  text: string
  html: string
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`
}

function link(origin: string, href: string | null, fallback: string): string {
  const path = href && href.startsWith('/') && !href.startsWith('//') ? href : fallback
  return `${origin}${path}`
}

function footer(what: StopWhat, stop: string): { text: string; html: string } {
  const why = what === 'summary' ? 'you chose a summary by email' : `you chose “${stopWhatLabel(what)}”`
  return {
    text: `You get this because ${why} in your TokenScope settings.\nStop these emails: ${stop}`,
    html: `<p style="color:#666;font-size:12px">You get this because ${esc(why)} in your TokenScope settings.
<a href="${esc(stop)}">Stop these emails</a></p>`,
  }
}

export function composeAtOnce(opts: { origin: string; menu: AlertMenu; line: AlertListLine; what: StopWhat; stopUrl: string }): ComposedMail {
  const url = link(opts.origin, opts.line.href, ALERT_MENU_PAGES[opts.menu].to)
  const f = footer(opts.what, opts.stopUrl)
  return {
    subject: clip(`TokenScope: ${opts.line.label}: ${opts.line.line}`, 150),
    text: `${opts.line.line}\n\nOpen it in TokenScope: ${url}\n\n${f.text}\n`,
    html: `<p>${esc(opts.line.line)}</p>
<p><a href="${esc(url)}">Open it in TokenScope</a></p>
${f.html}`,
  }
}

export interface SummarySection {
  menu: AlertMenu
  count: number
  lines: AlertListLine[]
}

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dayLabel = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`

function projectLine(p: FigureProject): string {
  if (p.incomplete && !(p.spentUsd > 0)) return `${p.name}: spend not known yet, ${p.budgetUsd === null ? 'no budget set' : `against a budget of ${money(p.budgetUsd)}`} (${p.incomplete}).`
  const spent = `${p.incomplete ? 'at least ' : ''}${money(p.spentUsd)}`
  if (p.budgetUsd === null) return `${p.name}: ${spent} spent, no budget set.`
  const head = `${p.name}: ${spent} of ${money(p.budgetUsd)}`
  if (p.incomplete) return `${head}, pace not shown (${p.incomplete}).`
  return p.exhaustsOn ? `${head}, on pace to reach the budget on ${dayLabel(p.exhaustsOn)}.` : `${head}, on pace to stay within it.`
}

// why(invariant): the lines are the reader's own figures, one per project they run, and nothing else; every sentence is built from the loaded figures so it can be checked against Home and My projects.
export function figuresLines(f: ReaderFigures): { heading: string; lines: string[] } {
  const lines: string[] = []
  const delta = f.lastMonthUsd === null ? null : f.spendUsd - f.lastMonthUsd
  const change =
    f.lastMonthUsd === null || delta === null
      ? ''
      : ` That is ${delta >= 0 ? 'up' : 'down'} ${money(Math.abs(delta))} (${Math.round((Math.abs(delta) / f.lastMonthUsd) * 100)}%) on the first days of last month.`
  lines.push(`Your usage so far this month is ${money(f.spendUsd)}.${change}`)
  if (f.untaggedUsd > 0) lines.push(`${money(f.untaggedUsd)} of it is not on a project yet and is waiting for you to tag it.`)
  for (const p of f.projects) lines.push(projectLine(p))
  return { heading: 'Your figures', lines }
}

export function composeSummary(opts: {
  origin: string
  sections: SummarySection[]
  stopUrl: string
  period: 'daily' | 'weekly'
  figures?: ReaderFigures | null
}): ComposedMail {
  const total = opts.sections.reduce((a, s) => a + s.count, 0)
  const parts = opts.sections.map((s) => {
    const page = ALERT_MENU_PAGES[s.menu]
    const shown = s.lines.slice(0, 3)
    const more = s.count - shown.length
    return { page, shown, more, url: `${opts.origin}${page.to}`, count: s.count }
  })
  const f = footer('summary', opts.stopUrl)
  const fig = opts.figures ? figuresLines(opts.figures) : null
  const text = parts
    .map((p) =>
      [`${p.page.title}: ${p.count}`, ...p.shown.map((l) => `  - ${l.line}`), ...(p.more > 0 ? [`  and ${p.more} more`] : []), `  ${p.url}`].join('\n'),
    )
    .join('\n\n')
  const html = parts
    .map(
      (p) => `<h3 style="margin:16px 0 4px">${esc(p.page.title)}: ${p.count}</h3>
<ul>${p.shown.map((l) => `<li>${esc(l.line)}</li>`).join('')}${p.more > 0 ? `<li>and ${p.more} more</li>` : ''}</ul>
<p><a href="${esc(p.url)}">Open the list</a></p>`,
    )
    .join('\n')
  const figText = fig ? `${fig.heading}\n${fig.lines.map((l) => `  - ${l}`).join('\n')}\n\n` : ''
  const figHtml = fig ? `<h3 style="margin:16px 0 4px">${esc(fig.heading)}</h3>\n<ul>${fig.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>\n` : ''
  return {
    subject: `TokenScope: ${total} ${total === 1 ? 'thing needs' : 'things need'} you (${opts.period === 'daily' ? 'daily' : 'weekly'} summary)`,
    text: `${figText}${text}\n\n${f.text}\n`,
    html: `${figHtml}${html}\n${f.html}`,
  }
}
