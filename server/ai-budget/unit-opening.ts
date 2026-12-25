import { CODEX_LABEL, OPENAI_LANE, codexLowerBoundUsd } from '../../shared/usage/openai-surface'
// why(rbac): every read takes one unit id the caller has already clamped to the viewer's units, and writes it into the SQL; no company figure is read.
// why(perf): the head is three statements (the unit's usage by day, its allocation, and its billable share by month); the detail is at most 4 more, all aggregated in the database.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BUDGET_TOOLS } from '../../shared/schemas/ai-budget'
import { modelDisplay } from '../../shared/format/model-display'
import { CACHE_READS_HANDOFF_KEY } from '../usage/cache-reads-handoff'
import { calendarMonthWindow } from '../utils/period'
import { completeProjectSpend } from '../usage/complete-spend'
import { shiftUtcDay, utcDaysInMonth, type ServerClock } from '../../shared/reports/clock'
import { M365_COPILOT_TOOL, m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { combinedIncompleteNote } from '../../shared/agent-cost/incomplete-words'
import type { AgentCostIncomplete } from '../../shared/agent-cost/types'
import { fetchAgentTotalsForProjects } from '../agent-cost/project-agent-totals'
import {
  BILLABLE_MONTHS,
  buildBillableShare,
  chartAriaSentence,
  openingSentence,
  splitChange,
  overBudgetLine,
  plural,
  signedUsd0,
  usd0,
  type BillableRow,
  type UnitChanges,
  type UnitMover,
  type UnitNeed,
  type UnitOpeningHead,
  type UsageToolKey,
} from '../../shared/ai-budget/unit-opening'
import { assignUnitPeopleHref } from '../../shared/reports/unit-people'
import { usageOfFamily } from '../../shared/usage/provider-capabilities'
import { ccRollupClamp, ccRollupFrom } from '../reporting/cost-centres'
import { rollupLive } from '../usage/m365-lane'
import { rollupUnpriced } from '../usage/spend/unpriced'
import { loadUnitUsageMonth, usageToolCase } from './unit-usage-forecast'
import { placedInUnit, unitPeopleNoProject } from './usage-lane'
import { addMonths } from './forecast-loader'
import { poolRowsOfMonth, utcMonthStartOf } from '../projects/pool-month'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const MOVERS_SHOWN = 4
const PER_DIMENSION = 6
const MIN_MOVE_USD = 1
const MAX_NEEDS = 3

const round2 = (n: number): number => Math.round(n * 100) / 100

// why(invariant): the six calendar months ending with this one, oldest first, by the server's own UTC month.
export function billableMonths(clock: ServerClock): string[] {
  const cur = clock.today.slice(0, 7)
  return Array.from({ length: BILLABLE_MONTHS }, (_, i) => addMonths(cur, i - (BILLABLE_MONTHS - 1)))
}

// why(invariant): the same unit rows as the head's spend (ccRollupFrom and ccRollupClamp), so the share is of the very dollars the head sentence states; spend on no project stays in the total and counts as not billable. Months are UTC days up to the last settled day; a month with usage that has no price, on any tool, is flagged, not guessed.
// why(rbac): one unit id, written into the SQL by the burn's own clamp.
async function readBillableRows(tx: Tx, unitId: string, w: { from: string; to: string }): Promise<BillableRow[]> {
  const rows = await tx.execute<{ month: string; total: string; billable: string; unpriced: boolean; unpriced_tools: UsageToolKey[] | null }>(sql`
    SELECT to_char(u.day, 'YYYY-MM') AS month,
           COALESCE(SUM(u.cost_usd), 0)::text AS total,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE p.type = 'billable'), 0)::text AS billable,
           COALESCE(bool_or(${rollupUnpriced('u')} > 0), false) AS unpriced,
           array_agg(DISTINCT ${usageToolCase}) FILTER (WHERE ${rollupUnpriced('u')} > 0) AS unpriced_tools
      FROM ${ccRollupFrom(unitId)} LEFT JOIN project p ON p.id = u.project_id
     WHERE ${ccRollupClamp(unitId)} AND u.day >= ${w.from}::date AND u.day < ${w.to}::date
     GROUP BY 1`)
  return [...rows].map((r) => {
    const cut = (n: number) => (r.unpriced ? codexLowerBoundUsd(n) : round2(n))
    return { month: r.month, totalUsd: cut(Number(r.total)), billableUsd: cut(Number(r.billable)), unpriced: r.unpriced, unpricedTools: r.unpriced_tools ?? [] }
  })
}

export async function loadUnitOpeningHead(tx: Tx, args: { unitId: string; unitName: string; clock: ServerClock }): Promise<UnitOpeningHead> {
  const months = billableMonths(args.clock)
  const [m, billableRows] = await Promise.all([
    loadUnitUsageMonth(tx, { unitId: args.unitId, clock: args.clock }),
    readBillableRows(tx, args.unitId, { from: `${months[0]}-01`, to: shiftUtcDay(args.clock.settledThrough, 1) }),
  ])
  const lastActual = [...m.days].reverse().find((d) => d.cumulativeActualUsd !== null)?.cumulativeActualUsd ?? null
  const reason = m.incomplete[0] ?? null
  const lastEnd = m.lastMonthCumulative.at(-1)?.cumulativeUsd ?? null
  return {
    unitId: args.unitId,
    unitName: args.unitName,
    month: m.month,
    today: args.clock.today,
    settledThrough: m.settledThrough,
    sentence: openingSentence({
      unitName: args.unitName,
      spentUsd: m.spentUsd,
      forecastUsd: m.forecastUsd,
      budgetUsd: m.budgetUsd,
      passesBudgetOn: m.passesBudgetOn,
      settledThrough: m.settledThrough,
      reason,
      atLeast: m.m365Incomplete,
    }),
    chartSentence: chartAriaSentence({
      unitName: args.unitName,
      settledThrough: m.settledThrough,
      actualUsd: lastActual,
      forecastUsd: m.forecastUsd,
      budgetUsd: m.budgetUsd,
      lastMonthEndUsd: lastEnd !== null && lastEnd > 0 ? lastEnd : null,
      lastMonthLowerBound: m.lastMonthLowerBound,
      lastMonthThrough: m.lastMonthThrough,
      atLeast: m.m365Incomplete !== null,
    }),
    budgetUsd: m.budgetUsd,
    spentUsd: m.spentUsd,
    forecastUsd: m.forecastUsd,
    passesBudgetOn: m.passesBudgetOn,
    days: m.days,
    lastMonthCumulative: m.lastMonthCumulative,
    byTool: m.byTool.map((t) => (billableRows.find((r) => r.month === m.month)?.unpricedTools?.includes(t.tool) ? { ...t, unpriced: true as const } : t)),
    notes: m.notes,
    billable: buildBillableShare({ rows: billableRows, month: m.month, settledThrough: m.settledThrough, months }),
  }
}

export interface ChangeWindow {
  from: string
  to: string
  prevFrom: string
  prevTo: string
  days: number
  settledDays: number
}

// why(invariant): the same number of days from the first of this month and of last month; when last month was shorter both stop at its last day; null on the first day of a month, when nothing has settled.
export function changeWindow(clock: ServerClock): ChangeWindow | null {
  const cur = clock.today.slice(0, 7)
  const from = `${cur}-01`
  if (clock.settledThrough < from) return null
  const settledDays = Number(clock.settledThrough.slice(8, 10))
  const prev = addMonths(cur, -1)
  const prevFrom = `${prev}-01`
  const days = Math.min(settledDays, utcDaysInMonth(prevFrom))
  return { from, to: shiftUtcDay(from, days), prevFrom, prevTo: shiftUtcDay(prevFrom, days), days, settledDays }
}

interface MoverRow {
  dim: 'project' | 'model' | 'split'
  k: string | null
  code: string | null
  name: string | null
  managers: string[] | null
  now_usd: string
  then_usd: string
  tot_now: string
  tot_then: string
  abs_total: string
  // why(invariant): set only on the one 'split' row, which carries the unit's totals for the people, use and model-mix split; null on every project and model row.
  tokens_now: string | null
  tokens_then: string | null
  people_now: string | null
  people_then: string | null
  // why(invariant): 'true' on the split row until the cache-read repair of migration 0235 reads 'done'; the split then says nothing rather than show use and price from rows written before it.
  cache_pending?: string | null
}

// why(invariant): the project and model changes read the usage of the people placed in the unit, wherever it is tagged, without Microsoft 365 Copilot; the box says so.
async function readMovers(tx: Tx, unitId: string, w: ChangeWindow, nowIso: string): Promise<MoverRow[]> {
  const rows = await tx.execute<MoverRow & Record<string, unknown>>(sql`
    WITH base AS (
      SELECT r.project_id, r.model, r.cost_usd, r.tokens, r.cache_read_tokens, r.teammate_id,
             (r.day >= ${w.from}::date AND r.day < ${w.to}::date) AS is_now,
             ${usageOfFamily('claude', sql`r.tool`)} AS is_claude
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.tool <> ${M365_COPILOT_TOOL}
         AND ((r.day >= ${w.from}::date AND r.day < ${w.to}::date) OR (r.day >= ${w.prevFrom}::date AND r.day < ${w.prevTo}::date))
    ), grouped AS (
      SELECT 'project' AS dim, project_id::text AS k,
             COALESCE(SUM(cost_usd) FILTER (WHERE is_now), 0) AS now_usd, COALESCE(SUM(cost_usd) FILTER (WHERE NOT is_now), 0) AS then_usd
        FROM base GROUP BY project_id
      UNION ALL
      SELECT 'model', COALESCE(model, 'unknown'),
             COALESCE(SUM(cost_usd) FILTER (WHERE is_now), 0), COALESCE(SUM(cost_usd) FILTER (WHERE NOT is_now), 0)
        FROM base WHERE is_claude GROUP BY COALESCE(model, 'unknown')
    ), ranked AS (
      SELECT g.*, SUM(now_usd) OVER (PARTITION BY dim) AS tot_now, SUM(then_usd) OVER (PARTITION BY dim) AS tot_then,
             SUM(ABS(now_usd - then_usd)) OVER (PARTITION BY dim) AS abs_total,
             row_number() OVER (PARTITION BY dim ORDER BY ABS(now_usd - then_usd) DESC, k NULLS LAST) AS rn
        FROM grouped g
    )
    (SELECT x.dim, x.k, p.code, p.display_name AS name,
           (SELECT array_agg(COALESCE(NULLIF(mt.display_name, ''), mt.email) ORDER BY lower(pa.effective), mt.id)
              FROM project_assignment pa JOIN teammate mt ON mt.id = pa.teammate_id
             WHERE x.dim = 'project' AND pa.project_id = p.id AND pa.role = 'manager' AND pa.effective @> ${nowIso}::timestamptz) AS managers,
           x.now_usd::text AS now_usd, x.then_usd::text AS then_usd, x.tot_now::text AS tot_now, x.tot_then::text AS tot_then, x.abs_total::text AS abs_total,
           NULL::text AS tokens_now, NULL::text AS tokens_then, NULL::text AS people_now, NULL::text AS people_then,
           NULL::text AS cache_pending
      FROM ranked x LEFT JOIN project p ON x.dim = 'project' AND p.id::text = x.k
     WHERE x.rn <= ${PER_DIMENSION} AND ABS(x.now_usd - x.then_usd) >= ${MIN_MOVE_USD}
     ORDER BY x.dim, x.rn)
    UNION ALL
    -- why(perf): the split's four totals ride the movers' own statement and its base rows, so the detail sends no statement more. Only usage with a token count is read, so cost and tokens describe the same rows.
    -- why(invariant): use is every token but cache reads, which are many and cheap; counting them made more context reuse read as more use and cheaper models.
    SELECT 'split', NULL, NULL, NULL, NULL,
           COALESCE(SUM(cost_usd) FILTER (WHERE is_now), 0)::text, COALESCE(SUM(cost_usd) FILTER (WHERE NOT is_now), 0)::text, '0', '0', '0',
           COALESCE(SUM(tokens - cache_read_tokens) FILTER (WHERE is_now), 0)::text, COALESCE(SUM(tokens - cache_read_tokens) FILTER (WHERE NOT is_now), 0)::text,
           COUNT(DISTINCT teammate_id) FILTER (WHERE is_now AND cost_usd > 0)::text, COUNT(DISTINCT teammate_id) FILTER (WHERE NOT is_now AND cost_usd > 0)::text,
           ((SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = ${CACHE_READS_HANDOFF_KEY}) IS DISTINCT FROM 'done')::text
      FROM base WHERE tokens > 0`)
  return [...rows]
}

const TOOL_LABEL = (key: string): string => (key === OPENAI_LANE ? CODEX_LABEL : key === 'other' ? 'other tools' : (BUDGET_TOOLS.find((b) => b.key === key)?.label ?? key))

export interface ToolMoveRow {
  tool: UsageToolKey
  now_usd: string
  then_usd: string
  unpriced_months: string[] | null
}

// why(invariant): a tool's change is a signed dollar figure only when both windows' dollars are complete; usage with no price counts as $0, so a change over such a window is left out and the reason is said instead.
export function toolMovers(rows: readonly ToolMoveRow[]): { movers: UnitMover[]; incompleteNote: string | null } {
  const unpriced = new Map<UsageToolKey, string[]>()
  for (const r of rows) if (r.unpriced_months?.length) unpriced.set(r.tool, [...new Set([...(unpriced.get(r.tool) ?? []), ...r.unpriced_months])].sort())
  const movers = rows
    .filter((r) => !unpriced.has(r.tool))
    .map((r): UnitMover => {
      const nowUsd = round2(Number(r.now_usd))
      const thenUsd = round2(Number(r.then_usd))
      const delta = round2(nowUsd - thenUsd)
      return { kind: 'tool', key: r.tool, deltaUsd: delta, nowUsd, thenUsd, projectId: null, managers: [], line: `${signedUsd0(delta)} in ${TOOL_LABEL(r.tool)}.` }
    })
    .filter((m) => Math.abs(m.deltaUsd) >= MIN_MOVE_USD)
    .sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd))
  const notes = [...unpriced].map(([tool, months]) =>
    tool === 'microsoft'
      ? `Microsoft 365 Copilot is not compared: ${m365IncompleteNote(months)}.`
      : `${TOOL_LABEL(tool)} is not compared: no price for some usage in ${months.join(', ')}.`,
  )
  return { movers, incompleteNote: notes.length > 0 ? notes.join(' ') : null }
}

// why(invariant): the tool changes read the same usage as the head and the burn (the unit's burn rows, per tool) over the same days of each month, so a tool's amount here is a part of the head's month total.
async function readUsageTools(tx: Tx, unitId: string, w: ChangeWindow): Promise<{ movers: UnitMover[]; incompleteNote: string | null }> {
  const inWindows = sql`((u.day >= ${w.from}::date AND u.day < ${w.to}::date) OR (u.day >= ${w.prevFrom}::date AND u.day < ${w.prevTo}::date))`
  const rows = await tx.execute<ToolMoveRow & Record<string, unknown>>(sql`
    SELECT ${usageToolCase} AS tool,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.day >= ${w.from}::date AND u.day < ${w.to}::date), 0)::text AS now_usd,
           COALESCE(SUM(u.cost_usd) FILTER (WHERE u.day >= ${w.prevFrom}::date AND u.day < ${w.prevTo}::date), 0)::text AS then_usd,
           array_agg(DISTINCT to_char(u.day, 'YYYY-MM')) FILTER (WHERE ${rollupUnpriced('u')} > 0) AS unpriced_months
      FROM ${ccRollupFrom(unitId)}
     WHERE ${ccRollupClamp(unitId)}
       AND ${inWindows}
     GROUP BY 1`)
  return toolMovers([...rows])
}

function moverOf(r: MoverRow): UnitMover {
  const nowUsd = round2(Number(r.now_usd))
  const thenUsd = round2(Number(r.then_usd))
  const delta = round2(nowUsd - thenUsd)
  const managers = r.managers ?? []
  if (r.dim === 'project') {
    const name = r.k === null ? 'work on no project' : `project ${r.name ?? r.code ?? 'unnamed'}`
    const who = managers.length > 0 ? ` Manager: ${managers.join(', ')}.` : r.k !== null ? ' No manager is named.' : ''
    return { kind: 'project', key: r.k ?? 'none', deltaUsd: delta, nowUsd, thenUsd, projectId: r.k, managers, line: `${signedUsd0(delta)} on ${name}.${who}` }
  }
  const totNow = Number(r.tot_now)
  const totThen = Number(r.tot_then)
  const share = totNow > 0 ? Math.round((nowUsd / totNow) * 100) : 0
  const was = totThen > 0 ? Math.round((thenUsd / totThen) * 100) : 0
  return {
    kind: 'model',
    key: r.k ?? '',
    deltaUsd: delta,
    nowUsd,
    thenUsd,
    projectId: null,
    managers: [],
    line: `${signedUsd0(delta)} on ${claudeModelWords(r.k)}: ${share}% of Claude spend, was ${was}%.`,
  }
}

// why(invariant): a model the display helper does not recognise comes back as its raw id; such a line names no id and says the model is unnamed.
function claudeModelWords(k: string | null): string {
  const d = modelDisplay(k ?? '')
  return d.family === 'other' ? 'an unnamed Claude model' : `Claude ${d.label}`
}

export function pickMovers(rows: readonly MoverRow[]): { movers: UnitMover[]; coverage: number | null } {
  const all = rows.filter((r) => r.dim !== 'split').map((r) => ({ r, m: moverOf(r) }))
  const chosen: typeof all = []
  for (const dim of ['project', 'model'] as const) {
    const top = all.filter((x) => x.r.dim === dim).sort((a, b) => Math.abs(b.m.deltaUsd) - Math.abs(a.m.deltaUsd))[0]
    if (top) chosen.push(top)
  }
  const rest = all.filter((x) => !chosen.includes(x)).sort((a, b) => Math.abs(b.m.deltaUsd) - Math.abs(a.m.deltaUsd))
  for (const x of rest) if (chosen.length < MOVERS_SHOWN) chosen.push(x)
  chosen.sort((a, b) => Math.abs(b.m.deltaUsd) - Math.abs(a.m.deltaUsd))
  const projectRows = all.filter((x) => x.r.dim === 'project')
  const abs = Number(projectRows[0]?.r.abs_total ?? 0)
  const covered = chosen.filter((x) => x.r.dim === 'project').reduce((a, x) => a + Math.abs(x.m.deltaUsd), 0)
  return { movers: chosen.map((x) => x.m), coverage: abs > 0 ? covered / abs : null }
}

// why(invariant): the sentence counts the tool changes of the list beside it, in usage; it says nothing about a bill.
export function changesSentence(movers: readonly UnitMover[], hasWindow: boolean, capped: { days: number } | null = null, someNotCompared = false): string {
  if (!hasWindow) return 'Changes since last month show from the second day of the month.'
  const tail = capped ? ` Compared over the first ${capped.days} days of each month, because last month was shorter.` : ''
  if (movers.length === 0) return `${someNotCompared ? 'Nothing else' : 'Nothing'} in usage has moved much by tool since last month.${tail}`
  return `${plural(movers.length, 'change', 'changes')} in usage by tool since last month.${tail}`
}

export function usageChangesSentence(movers: readonly UnitMover[], coverage: number | null): string {
  if (movers.length === 0) return 'Nothing has moved much in usage.'
  const many = plural(movers.length, 'change', 'changes')
  return coverage !== null && coverage >= 0.5 ? `${many} explain most of the movement in usage.` : `${many} stand out in usage.`
}

export async function loadUnitChanges(tx: Tx, args: { unitId: string; clock: ServerClock }): Promise<UnitChanges> {
  const window = changeWindow(args.clock)
  if (!window) return { sentence: changesSentence([], false), window: null, movers: [], usageSentence: '', usageMovers: [], incompleteNote: null, split: null }
  const [{ movers, incompleteNote }, rows] = await Promise.all([readUsageTools(tx, args.unitId, window), readMovers(tx, args.unitId, window, args.clock.now)])
  const usage = pickMovers(rows)
  const capped = window.days < window.settledDays ? { days: window.days } : null
  return {
    sentence: changesSentence(movers, true, capped, incompleteNote !== null),
    window,
    movers,
    usageSentence: usageChangesSentence(usage.movers, usage.coverage),
    usageMovers: usage.movers,
    incompleteNote,
    split: splitOf(rows),
  }
}

// why(invariant): the split reads the one 'split' row, and only says anything when it holds both months' people and tokens.
export function splitOf(rows: readonly MoverRow[]): ReturnType<typeof splitChange> {
  const r = rows.find((x) => x.dim === 'split')
  if (!r || r.cache_pending === 'true') return null
  return splitChange({
    peopleThen: Number(r.people_then ?? 0),
    peopleNow: Number(r.people_now ?? 0),
    tokensThen: Number(r.tokens_then ?? 0),
    tokensNow: Number(r.tokens_now ?? 0),
    usdThen: Number(r.then_usd),
    usdNow: Number(r.now_usd),
  })
}

interface BudgetedRow {
  project_id: string
  code: string
  name: string
  budget: string
  managers: string[] | null
}

interface OverRow extends BudgetedRow {
  spent: string
  unpricedMonths: string[]
  agentIncomplete: AgentCostIncomplete[]
}

interface NoProjectRow {
  usd: string
  people: number
}

// why(invariant): a project is over its budget when its spend this month, by anyone on any tool, passes its budget for this UTC month (poolRowsOfMonth, the budget the project page and the alert use). The spend is the live total the budget alert reads (completeProjectSpend over the calendar month, plus the agents' run cost with its gaps), and the line names that basis: the project page's figure can differ while assigned usage is still being worked out.
async function readOverBudget(tx: Tx, unitId: string, clock: ServerClock): Promise<OverRow[]> {
  const nowIso = clock.now
  const rows = await tx.execute<BudgetedRow & Record<string, unknown>>(sql`
    WITH mine AS (
      SELECT p.id, p.code, p.display_name FROM project p
       WHERE p.cost_owning_unit_id = ${unitId}::uuid AND (p.end_date IS NULL OR p.end_date > ${nowIso}::timestamptz)
    ), bud AS (
      SELECT mi.id AS project_id, SUM(c.budget_usd) AS budget
        FROM mine mi
        CROSS JOIN LATERAL (${poolRowsOfMonth(sql`mi.id`, utcMonthStartOf(sql`${nowIso}::timestamptz`))}) c
       GROUP BY mi.id HAVING SUM(c.budget_usd) > 0
    )
    SELECT m.id::text AS project_id, m.code, m.display_name AS name, b.budget::text AS budget,
           (SELECT array_agg(COALESCE(NULLIF(mt.display_name, ''), mt.email) ORDER BY lower(pa.effective), mt.id)
              FROM project_assignment pa JOIN teammate mt ON mt.id = pa.teammate_id
             WHERE pa.project_id = m.id AND pa.role = 'manager' AND pa.effective @> ${nowIso}::timestamptz
                AND mt.is_active AND mt.signed_in_at IS NOT NULL) AS managers
      FROM mine m JOIN bud b ON b.project_id = m.id`)
  const budgeted = [...rows]
  if (budgeted.length === 0) return []
  // why(perf): ONE statement for every budgeted project of the unit, however many there are.
  const ids = budgeted.map((r) => r.project_id)
  const spend = await completeProjectSpend(tx, calendarMonthWindow(new Date(nowIso)), { projectIds: ids })
  const agents = await fetchAgentTotalsForProjects(tx, ids, `${clock.today.slice(0, 7)}-01`, clock.today, clock.settledThrough)
  return budgeted
    .map((r): OverRow => ({
      ...r,
      spent: String((spend.get(r.project_id)?.costUsd ?? 0) + (agents.get(r.project_id)?.costUsd ?? 0)),
      unpricedMonths: spend.get(r.project_id)?.m365?.unpricedMonths ?? [],
      agentIncomplete: agents.get(r.project_id)?.incomplete ?? [],
    }))
    .filter((r) => Number(r.spent) > Number(r.budget))
    .sort((x, y) => Number(y.spent) - Number(y.budget) - (Number(x.spent) - Number(x.budget)) || x.code.localeCompare(y.code))
    .slice(0, MAX_NEEDS)
}

// why(invariant): this month to the last settled day; those people are who a reminder reaches.
async function readNoProject(tx: Tx, unitId: string, w: { from: string; to: string }): Promise<NoProjectRow> {
  const [row] = [
    ...(await tx.execute<NoProjectRow & Record<string, unknown>>(sql`
      SELECT COALESCE(SUM(r.cost_usd), 0)::text AS usd, COUNT(DISTINCT r.teammate_id)::int AS people
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.day >= ${w.from}::date AND r.day < ${w.to}::date AND ${unitPeopleNoProject}
       HAVING SUM(r.cost_usd) > 0`)),
  ]
  return row ?? { usd: '0', people: 0 }
}

// why(invariant): the card counts its people's untagged work by placement, which no Business Unit's usage holds until it is tagged, so the line says why the usage below leaves it out.
export function noProjectLine(usd: number, people: number): string {
  return `${usd0(usd)} of work by people in this unit is on no project (${plural(people, 'person', 'people')}). Untagged work counts in no Business Unit until it is tagged, so the usage below leaves it out.`
}

export function askLabel(managers: readonly string[]): string | null {
  if (managers.length === 0) return null
  const first = managers[0]!
  return managers.length === 1 ? `Ask ${first}` : `Ask ${first} and ${plural(managers.length - 1, 'other', 'others')}`
}

export function rankNeeds(needs: UnitNeed[]): UnitNeed[] {
  return [...needs].sort((a, b) => b.dollars - a.dollars).slice(0, MAX_NEEDS)
}

export async function loadUnitNeeds(tx: Tx, args: { unitId: string; clock: ServerClock }): Promise<UnitNeed[]> {
  const { unitId, clock } = args
  const cur = clock.today.slice(0, 7)
  if (clock.settledThrough < `${cur}-01`) return []
  const w = { from: `${cur}-01`, to: shiftUtcDay(clock.settledThrough, 1) }
  const daysLeft = utcDaysInMonth(`${cur}-01`) - Number(clock.today.slice(8, 10))
  const [over, none] = await Promise.all([readOverBudget(tx, unitId, clock), readNoProject(tx, unitId, w)])
  const needs: UnitNeed[] = over.map((o) => {
    const managers = o.managers ?? []
    const spent = Number(o.spent)
    const budget = Number(o.budget)
    return {
      kind: 'project-over-budget',
      dollars: round2(spent - budget),
      projectId: o.project_id,
      managerCount: managers.length,
      askLabel: askLabel(managers),
      incomplete: combinedIncompleteNote(m365IncompleteNote(o.unpricedMonths), o.agentIncomplete),
      line: overBudgetLine({ name: o.name, spentUsd: spent, budgetUsd: budget, daysLeft, unpricedMonths: o.unpricedMonths, agentIncomplete: o.agentIncomplete }),
    }
  })
  const noneUsd = Number(none.usd)
  if (noneUsd >= 0.5 && none.people > 0) {
    needs.push({
      kind: 'no-project',
      dollars: round2(noneUsd),
      people: none.people,
      assignHref: assignUnitPeopleHref(unitId),
      line: noProjectLine(noneUsd, none.people),
    })
  }
  return rankNeeds(needs)
}
