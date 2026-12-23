import type { PracticeBody, PracticeCell, PracticeTrend } from '../../shared/finops/practice'
import { csvEscape } from '../utils/csv-escape'
import { leverWindow } from './snapshot'

export const PRACTICE_CSV_COLUMNS = [
  'WindowStart',
  'WindowEnd',
  'Scope',
  'Tool',
  'Measure',
  'Value',
  'PeopleShowing',
  'PeopleJudged',
  'ActiveDevelopers',
  'Source',
  'Note',
] as const

type Row = Record<(typeof PRACTICE_CSV_COLUMNS)[number], string>

const figure = (v: number | null) => (v === null ? '' : v.toFixed(4))

function noteOf(cell: PracticeCell): string {
  if (cell.kind === 'missing') return `Not collected by TokenScope. ${cell.text}`
  if (cell.kind === 'share' && cell.state === 'too-few') return 'Too small to judge'
  if (cell.kind === 'rate' && cell.tooFew) return 'Too small to judge'
  return cell.value === null ? 'Not enough data to judge yet' : ''
}

// why(invariant): every cell of the page has its row, the ones without a figure included, so a file never reads as if a tool had no such habit; a week that is not drawn has no row.
export function practiceCsv(body: PracticeBody): string {
  const day = body.clock.day
  const scope = body.scope.regions.find((r) => r.id === body.scope.regionId)?.name ?? (body.scope.regionId ? 'Unknown region' : 'Whole organisation')
  const row = (end: string, tool: string, measure: string, rest: Partial<Row>): Row => ({
    WindowStart: leverWindow(end).firstDay,
    WindowEnd: end,
    Scope: scope,
    Tool: tool,
    Measure: measure,
    Value: '',
    PeopleShowing: '',
    PeopleJudged: '',
    ActiveDevelopers: '',
    Source: '',
    Note: '',
    ...rest,
  })
  const weekly = (trend: PracticeTrend, tool: string, measure: string, source: string) =>
    trend.points.flatMap((p, i) => (p === null || body.weeks[i] === day ? [] : [row(body.weeks[i]!, tool, measure, { Value: figure(p), Source: source, Note: 'Weekly trend' })]))

  const rows: Row[] = []
  if (day) {
    const everyTool = 'All tools'
    rows.push(row(day, everyTool, 'Active developers', { Value: String(body.activeDevelopers), ActiveDevelopers: String(body.activeDevelopers) }))
    const cost = body.costPerDevDay
    for (const [measure, trend, note] of [
      ['AI cost per active developer day, USD', cost, cost.lowerBound ? `${cost.value === null ? 'Unknown' : 'At least'}: some usage has no price` : ''],
      ['Share of spend on frontier models', body.frontierShare, 'Of priced spend on models with a known tier'],
    ] as const) {
      rows.push(row(day, everyTool, measure, { Value: figure(trend.value), Note: note }), ...weekly(trend, everyTool, measure, ''))
    }
    for (const r of body.rows)
      for (const { tool, name, active } of body.tools) {
        const cell = r.cells[tool]
        const counts =
          cell.kind === 'share' ? { PeopleShowing: cell.showing === null ? '' : String(cell.showing), PeopleJudged: String(cell.judged), ActiveDevelopers: String(cell.active) } : { ActiveDevelopers: String(active) }
        rows.push(
          row(day, name, r.name, {
            ...counts,
            Value: cell.kind === 'missing' ? '' : figure(cell.value),
            Source: cell.kind === 'missing' ? '' : cell.source,
            Note: noteOf(cell),
          }),
        )
        if (cell.kind !== 'missing') rows.push(...weekly(cell, name, r.name, cell.source))
      }
  }
  return [PRACTICE_CSV_COLUMNS.join(','), ...rows.map((r) => PRACTICE_CSV_COLUMNS.map((c) => csvEscape(r[c])).join(','))].join('\n') + '\n'
}
