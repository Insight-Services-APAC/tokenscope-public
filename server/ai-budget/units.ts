import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BUDGET_TOOLS, type BudgetToolKey } from '../../shared/schemas/ai-budget'
import type {
  AiBudgetUnits,
  FigureClass,
  ToolReconciliation,
  UnallocatedLine,
  UnitFigure,
  UnitPanel,
  UnitRow,
} from '../../shared/ai-budget/types'
import {
  billedByUnit,
  billedPartialMonths,
  type BilledScope,
  type BilledUnitRow,
} from '../billed/billed-unit-reader'
import { billedMicrosoftMonthly } from '../billed/billed-series'
import { isChargeableRow } from '../billed/billed-classes'
import { BILL_PROVIDERS, OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import type { AiBudgetAudience } from './audience'
import { periodRange, readProjectBudgets, readUnitBudgets } from './budget-reader'
import { loadForecastContext, type ToolRun } from './forecast-loader'
import { openaiUnread, openaiUnreadNotes } from '../usage/spend/openai-unread'
import { clockOf, incompletenessOf, monthTotal, round2, spendFlag, statusOf, type Incompleteness } from './summary'
import { addCharges, billCharge, chargeGap, knownCharge, type Charge } from '../usage/spend/charge'
import { monthWindow, unitTopPeople, unitTopProjects } from './usage-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const MICROSOFT_NOTE = 'Microsoft 365 Copilot dollars are estimated, indicative per unit, and are never part of a chargeable total.'
export const OWNER_FORECAST_NOTE =
  'A month forecast is not shown for your Business Units: it is built from company-wide figures. The status shows only whether spend so far is already over budget.'
export const UNIT_LENS_NOTE =
  'Spend is the billed lane: Claude as homed chargeback, GitHub Copilot as the pooled figure where the organisation-to-unit map gives one, Microsoft as indicative. Projects and people below are usage.'

const BILLED_AND_INDICATIVE = ['metered', 'seat', 'unclassified', 'indicative'] as const

const TOOL_OF: Record<BilledUnitRow['provider'], BudgetToolKey> = { anthropic: 'anthropic', github: 'github', microsoft: 'microsoft', openai: 'openai' }
const labelOf = (k: BudgetToolKey): string => BUDGET_TOOLS.find((t) => t.key === k)!.label

function figureClass(provider: BilledUnitRow['provider'], mode: AiBudgetUnits['copilot_mode']): FigureClass {
  if (provider === 'microsoft') return 'indicative'
  if (provider === 'github') return mode === 'chargeback' ? 'chargeback' : 'pooled'
  return 'billed-homed'
}

// why(provider): the cost of the days OpenAI's bill was not read for.
const NOT_READ: Charge = { usd: null, complete: false }

const rounded = (c: Charge): Charge => ({ ...c, usd: c.usd === null ? null : round2(c.usd) })
const rowsCharge = (rows: readonly BilledUnitRow[]): Charge => {
  return rounded(addCharges(...rows.map((r) => billCharge(r.provider, r.amountUsd, r.complete, r.unpriced))))
}

export function figuresOf(rows: readonly BilledUnitRow[], mode: AiBudgetUnits['copilot_mode']): UnitFigure[] {
  const by = new Map<BudgetToolKey, UnitFigure & { usd: number; chargeableUsd: number; uncharged?: true }>()
  for (const r of rows) {
    const tool = TOOL_OF[r.provider]
    const f = by.get(tool) ?? {
      tool,
      label: labelOf(tool),
      class: figureClass(r.provider, mode),
      usd: 0,
      chargeable: false,
      estimated: r.provider === 'microsoft',
      complete: true,
      unclassified_usd: 0,
      chargeableUsd: 0,
    }
    f.usd += r.amountUsd
    if (r.provider !== 'microsoft' && isChargeableRow(r, mode)) f.chargeableUsd += r.amountUsd
    if (r.costClass === 'unclassified') f.unclassified_usd += r.amountUsd
    // why(invariant): a unit never holds the remainder, so nothing cancels a person of its own without a price.
    f.complete = f.complete && r.complete && r.unpriced === 0
    if (r.charged === false) f.uncharged = true
    by.set(tool, f)
  }
  return [...by.values()]
    .map(({ chargeableUsd, uncharged, ...f }) => ({
      ...f,
      usd: billCharge(f.tool, round2(f.usd), f.complete).usd,
      unclassified_usd: round2(f.unclassified_usd),
      chargeable: !f.estimated && !uncharged && Math.abs(chargeableUsd - f.usd) < 0.005,
    }))
    .sort((a, b) => a.tool.localeCompare(b.tool))
}

// why(invariant): a unit that used Codex on a day no bill was read for has at least what was read, or an unknown amount when that is nothing.
function withUnread(figures: UnitFigure[], mode: AiBudgetUnits['copilot_mode']): UnitFigure[] {
  const tool = TOOL_OF[OPENAI_BILL_PROVIDER]
  const have = figures.find((f) => f.tool === tool) ?? {
    tool, label: labelOf(tool), class: figureClass(OPENAI_BILL_PROVIDER, mode), usd: null,
    chargeable: false, estimated: false, complete: false, unclassified_usd: 0,
  }
  const unread = { ...have, usd: billCharge(tool, have.usd ?? 0, false).usd, complete: false }
  return [...figures.filter((f) => f.tool !== tool), unread].sort((a, b) => a.tool.localeCompare(b.tool))
}

// why(invariant): the unit's forecast is scaled by its tool's, which can go either way when days were filled in. runs is null when what is spent decides alone: there is no forecast, or it already passes the budget.
export function unitIncompleteness(
  figures: readonly Pick<UnitFigure, 'tool' | 'complete'>[],
  runs: readonly Pick<ToolRun, 'tool' | 'gapsOnlyAdd'>[] | null,
): Incompleteness {
  return incompletenessOf(figures.filter((f) => !f.complete).map((f) =>
    BILL_PROVIDERS[f.tool].unpricedLines && (runs === null || runs.find((r) => r.tool === f.tool)?.gapsOnlyAdd === true)))
}

interface UnitMeta {
  id: string
  code: string
  name: string
  owners: string[]
}

// why(rbac): scope is written into the SQL; ids come from the audience clamp or from billed rows the clamp already limited.
async function readUnitMeta(tx: Tx, ids: readonly string[] | 'all'): Promise<Map<string, UnitMeta>> {
  const rows = await tx.execute<{ id: string; code: string; name: string; owners: string[] | null }>(sql`
    SELECT ou.id::text AS id, ou.code, ou.display_name AS name,
           ARRAY(SELECT COALESCE(t.display_name, t.email) FROM cou_owner co JOIN teammate t ON t.id = co.teammate_id
                  WHERE co.org_unit_id = ou.id AND co.revoked_at IS NULL ORDER BY 1) AS owners
      FROM org_unit ou
     WHERE ou.is_cost_owning_unit = TRUE
       AND (ou.retired_at IS NULL OR ou.id = ANY(${sql.param(ids === 'all' ? [] : [...ids])}::uuid[]))
       AND ${ids === 'all' ? sql`TRUE` : sql`ou.id = ANY(${sql.param([...ids])}::uuid[])`}
     ORDER BY ou.display_name, ou.id`)
  return new Map([...rows].map((r) => [r.id, { id: r.id, code: r.code, name: r.name, owners: r.owners ?? [] }]))
}

async function readNamesOf(tx: Tx, ids: readonly string[]): Promise<Map<string, UnitMeta>> {
  if (ids.length === 0) return new Map()
  const rows = await tx.execute<{ id: string; code: string; name: string }>(sql`
    SELECT id::text AS id, code, display_name AS name FROM org_unit WHERE id = ANY(${sql.param([...ids])}::uuid[])`)
  return new Map([...rows].map((r) => [r.id, { id: r.id, code: r.code, name: r.name, owners: [] }]))
}

export interface UnitsArgs {
  now: Date
  year: number
  month: string | null
  unit: string | null
  audience: AiBudgetAudience
  copilotMode: AiBudgetUnits['copilot_mode']
  microsoftOn: boolean
  people: { limit: number; cursor: string | null; q: string | null }
}

export interface UnitsResult {
  body: AiBudgetUnits
  peopleAudit: { unitId: string; rowCount: number; searched: boolean; window: { from: string; to: string } } | null
}

export class UnitNotVisible extends Error {}

export async function buildUnits(tx: Tx, a: UnitsArgs): Promise<UnitsResult> {
  const clock = clockOf(a.now)
  const owner = a.audience.kind === 'owner'
  const period = periodRange(a.year, a.month)
  const window = a.month ? monthWindow(a.month) : { from: `${a.year}-01-01`, to: `${a.year + 1}-01-01` }
  const scope: BilledScope = a.audience.kind === 'owner' ? { kind: 'units', unitIds: a.audience.unitIds } : { kind: 'platform' }
  const clamp: readonly string[] | 'all' = a.audience.kind === 'owner' ? a.audience.unitIds : 'all'

  if (a.unit && a.audience.kind === 'owner' && !a.audience.unitIds.includes(a.unit)) throw new UnitNotVisible()

  const [rows, unitBudgets, projectBudgets, partial, msMonths] = await Promise.all([
    billedByUnit(tx, window, scope, { classes: BILLED_AND_INDICATIVE }),
    readUnitBudgets(tx, period, clamp),
    readProjectBudgets(tx, period, clamp),
    billedPartialMonths(tx, window, scope),
    !owner && a.microsoftOn ? billedMicrosoftMonthly(tx, window) : Promise.resolve([]),
  ])
  const metaAll = owner ? await readUnitMeta(tx, clamp) : await readUnitMeta(tx, 'all')

  const byUnit = new Map<string, BilledUnitRow[]>()
  const unallocatedRows: BilledUnitRow[] = []
  for (const r of rows) {
    if (r.unitId === null) unallocatedRows.push(r)
    else byUnit.set(r.unitId, [...(byUnit.get(r.unitId) ?? []), r])
  }
  const missingMeta = [...byUnit.keys()].filter((id) => !metaAll.has(id))
  const extra = await readNamesOf(tx, missingMeta)

  const cur = clock.today.slice(0, 7)
  const currentMonthView = a.month !== null && a.month === cur
  // why(rbac): the forecast scales a unit by company-wide forecast-to-spend ratios; shown to an owner, that ratio lets them back out company figures, so an owner gets no forecast figure.
  const forecastMonth = currentMonthView && !owner
  const ctx = forecastMonth
    ? await loadForecastContext(tx, { now: a.now, year: a.year, microsoftOn: a.microsoftOn, withDrivers: false })
    : null
  const apportion = (tool: BudgetToolKey): number | null => {
    const run = ctx?.runs.find((r) => r.tool === tool)
    if (!run || run.forecast.status !== 'forecast') return null
    const spent = monthTotal(run, cur)
    const total = run.forecast.months.find((m) => m.month === cur)?.total_usd ?? 0
    return spent > 0 ? total / spent : null
  }

  const incompleteAll: string[] = []
  // why(provider): a workspace's gap belongs to no unit, so it marks no figure; an owner still gets its note, because their units may have used it.
  const unreadBill = await openaiUnread(tx, { ...window, today: clock.today }, a.audience.kind === 'owner' ? a.audience.unitIds : null, true)
  incompleteAll.push(...openaiUnreadNotes(unreadBill))
  const unreadUnits = [...(unreadBill?.units ?? [])].filter((u): u is string => u !== null)
  const ids = new Set<string>([...byUnit.keys(), ...unitBudgets.keys(), ...unreadUnits])
  const units: UnitRow[] = []
  for (const id of ids) {
    const meta = metaAll.get(id) ?? extra.get(id)
    if (!meta) continue
    const read = figuresOf(byUnit.get(id) ?? [], a.copilotMode)
    const missing = read.filter((f) => !f.complete)
    const figures = unreadBill?.units.has(id) ? withUnread(read, a.copilotMode) : read
    const billed = rounded(addCharges(...figures.filter((f) => !f.estimated).map((f) => billCharge(f.tool, f.usd ?? 0, f.complete))))
    const indicative = round2(figures.filter((f) => f.estimated).reduce((s, f) => s + (f.usd ?? 0), 0))
    const own = unitBudgets.get(id) ?? null
    const projectSum = projectBudgets.get(id) ?? null
    let forecast: number | null = null
    if (forecastMonth) {
      const parts = figures.map((f) => ({ f, k: apportion(f.tool) }))
      forecast = parts.length > 0 && parts.every((p) => p.k !== null && p.f.usd !== null) ? round2(parts.reduce((s, p) => s + (p.f.usd as number) * (p.k as number), 0)) : null
    }
    const total = addCharges(billed, knownCharge(indicative))
    const spent = round2(total.usd ?? 0)
    const incomplete = unitIncompleteness(figures, own !== null && spent > own ? null : (ctx?.runs ?? null))
    if (missing.length > 0) incompleteAll.push(`${meta.name}: a figure depends on a missing day or price`)
    const withheld = owner && currentMonthView && own !== null && spent <= own
    const st =
      own === null
        ? { status: 'no-budget' as const, over_by_usd: null }
        : withheld
          ? { status: 'no-forecast' as const, over_by_usd: null }
          : statusOf({ budget: own, forecast: Math.max(spent, forecast ?? 0), incomplete })
    units.push({
      unit_id: id,
      code: meta.code,
      name: meta.name,
      owners: meta.owners,
      figures,
      billed_usd: billed.usd,
      indicative_usd: indicative,
      spent_usd: total.usd === null ? null : spent,
      ...spendFlag(total),
      own_budget_usd: own,
      project_budgets_usd: own === null ? projectSum : null,
      project_budgets_label: own === null && projectSum !== null ? 'project budgets (usage)' : null,
      month_forecast_usd: forecast,
      status: st.status,
      over_by_usd: st.over_by_usd,
    })
  }
  units.sort((x, y) => (y.spent_usd ?? 0) - (x.spent_usd ?? 0) || x.name.localeCompare(y.name))

  let unallocated: UnallocatedLine[] | null = null
  let reconciliation: ToolReconciliation[] | null = null
  let totals: AiBudgetUnits['totals'] = null
  if (!owner) {
    unallocated = []
    reconciliation = []
    const withOpenai = unreadBill !== null || rows.some((r) => r.provider === OPENAI_BILL_PROVIDER)
    for (const provider of ['anthropic', 'github', ...(withOpenai ? [OPENAI_BILL_PROVIDER] : [])] as const) {
      const tool = TOOL_OF[provider]
      const un = unallocatedRows.filter((r) => r.provider === provider)
      const unread = provider === OPENAI_BILL_PROVIDER ? unreadBill : null
      const unallocatedSpend = addCharges(rowsCharge(un), unread?.units.has(null) ? NOT_READ : undefined)
      const inUnits = addCharges(rowsCharge(rows.filter((r) => r.provider === provider && r.unitId !== null)), unread && unreadUnits.length > 0 ? NOT_READ : undefined)
      const all = rounded(addCharges(inUnits, unallocatedSpend))
      unallocated.push({
        tool, label: labelOf(tool), usd: unallocatedSpend.usd, class: figureClass(provider, a.copilotMode), estimated: false,
        funding_report_behind: false, signed_usd: null, ...spendFlag(unallocatedSpend),
      })
      reconciliation.push({
        tool, label: labelOf(tool), total_usd: all.usd, units_usd: inUnits.usd, unallocated_usd: unallocatedSpend.usd, ...spendFlag(all),
        ...(chargeGap(inUnits) ? { units_incomplete: chargeGap(inUnits) } : {}),
        ...(chargeGap(unallocatedSpend) ? { unallocated_incomplete: chargeGap(unallocatedSpend) } : {}),
      })
    }
    if (a.microsoftOn) {
      const line = msMonths.filter((m) => m.lineUsd !== null)
      const unitsUsd = round2(msMonths.reduce((s, m) => s + m.unitsIndicativeUsd, 0))
      const un = round2(line.reduce((s, m) => s + (m.unallocatedUsd ?? 0), 0))
      const signed = line.length === 0 ? null : round2(line.reduce((s, m) => s + (m.signedUsd ?? 0), 0))
      const behind = line.some((m) => (m.signedUsd ?? 0) < 0)
      const anyIncomplete = msMonths.some((m) => m.incomplete)
      if (anyIncomplete) incompleteAll.push('Microsoft: the funding report for a month in this period is missing')
      unallocated.push({
        tool: 'microsoft', label: labelOf('microsoft'), usd: un, class: 'company-line-remainder', estimated: true,
        funding_report_behind: behind, signed_usd: signed,
      })
      reconciliation.push({
        tool: 'microsoft', label: labelOf('microsoft'),
        total_usd: line.length === 0 ? null : round2(line.reduce((s, m) => s + (m.lineUsd ?? 0), 0)),
        units_usd: unitsUsd, unallocated_usd: un,
      })
    }
    const billedAll = rounded(addCharges(rowsCharge(rows.filter((r) => r.provider !== 'microsoft')), unreadBill ? NOT_READ : undefined))
    const indicativeAll = round2(units.reduce((s, u) => s + u.indicative_usd, 0))
    const budgetSum = round2([...unitBudgets.values()].reduce((s, v) => s + v, 0))
    const spentAll = addCharges(billedAll, knownCharge(indicativeAll))
    totals = { billed_usd: billedAll.usd, indicative_usd: indicativeAll, spent_usd: spentAll.usd === null ? null : round2(spentAll.usd), ...spendFlag(spentAll), budget_usd: unitBudgets.size > 0 ? budgetSum : null }
  }

  let selected: UnitPanel | null = null
  let peopleAudit: UnitsResult['peopleAudit'] = null
  if (a.unit) {
    const row = units.find((u) => u.unit_id === a.unit)
    const meta = metaAll.get(a.unit) ?? (await readNamesOf(tx, [a.unit])).get(a.unit)
    if (!meta) throw new UnitNotVisible()
    const panelMonth = a.month ?? (cur.startsWith(`${a.year}-`) ? cur : `${a.year}-12`)
    const pw = monthWindow(panelMonth)
    const projects = await unitTopProjects(tx, a.unit, pw)
    const canSeePeople = a.audience.grants.teammate === 'people-scope'
    let people: UnitPanel['people'] = { visible: false, reason: 'Your role does not grant the people view.', rows: [], total: 0, next_cursor: null }
    if (canSeePeople) {
      const p = await unitTopPeople(tx, a.unit, pw, a.people)
      people = { visible: true, reason: null, rows: p.rows, total: p.total, next_cursor: p.nextCursor }
      peopleAudit = { unitId: a.unit, rowCount: p.rows.length, searched: a.people.q !== null && a.people.q !== '', window: pw }
    }
    selected = {
      unit_id: a.unit,
      month: panelMonth,
      window: pw,
      figures: row?.figures ?? [],
      lens_note: UNIT_LENS_NOTE,
      projects: projects.rows,
      projects_total: projects.total,
      people,
    }
  }

  return {
    body: {
      view: 'by-unit',
      year: a.year,
      period: { kind: period.kind, month: a.month, from: window.from, to: window.to },
      clock: clockOf(a.now, ctx?.settledThrough ?? null),
      clamped_to_owned_units: owner,
      copilot_mode: a.copilotMode,
      units,
      unallocated,
      reconciliation,
      totals,
      incomplete: [...new Set(incompleteAll)],
      partial_months: partial,
      microsoft_note: a.microsoftOn ? MICROSOFT_NOTE : null,
      forecast_note: owner && currentMonthView ? OWNER_FORECAST_NOTE : null,
      selected_unit: selected,
    },
    peopleAudit,
  }
}
