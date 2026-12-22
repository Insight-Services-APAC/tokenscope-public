import { createHash } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { providerDetailNote } from '../../shared/reports/provider-detail-floor'
import { billedAnthropicDaily, billedMicrosoftMonthly, billedMonthly } from '../billed/billed-series'
import { billedByUnit, billedTotal, microsoftSigned } from '../billed/billed-unit-reader'
import { BILLED_AXES, fetchBilledAxis } from '../reporting/engine/billed-axis'
import { wholeCompanyFinance, wholeCompanyUsage } from '../reporting/engine/scope'
import { fetchTierExposure } from '../reporting/engine/tier-exposure'
import { fetchFinanceTrustExtras } from '../reporting/finance-trust'
import { COST_CENTRE_DRILL_AXES, fetchCostCentreBurnDrivers, fetchCostCentreHeroes } from '../reporting/cost-centres'
import { fetchProjectChargebackCells, fetchProjectChargebackContributors, fetchProjectChargebackSeries } from '../reporting/project-chargeback'
import { reportingSnapshotDelta } from '../governance/reporting-snapshot'
import { fetchTeammateContribution, fetchTeammateTokenSheet, subjectHasInScopeRow } from '../reporting/teammate'
import { getMyDeclaredPersonal, getMyToolGaps } from '../utils/me-lens'
import { getMyUsage, getUnallocatedSummary } from '../utils/me-queries'
import { computeAbDecomposition } from './ab-decomposition'
import { myClaudeQuotaSpend, myToolProjectSpend } from './me-tool-spend'
import { m365RowBuiltSql } from '../m365/people'
import { usageMonthFloor } from '../reporting/month-floor'
import {
  ONE_PROJECT_PAGE,
  completeCostCentreProjectResiduals,
  completeOneProjectSpend,
  completeProjectAxisPopulation,
  completeProjectAxisSpend,
  completeProjectCostCells,
  completeProjectDailySpend,
  completeProjectMemberLaneExclusions,
  completeProjectPeople,
  completeProjectSpend,
  completeProjectSpendByMember,
  completeTeammateModelMix,
  completeTeammateProjectSpend,
  projectAssignedFreshness,
  projectTotalsBasis,
  projectTotalsFreshness,
} from './complete-spend'
import {
  spendByActivity,
  spendBySurface,
  spendModelMix,
  spendModelSeries,
  spendModelSeriesWithTaggedDays,
  spendTaggedDays,
  surfaceLines,
  toKindRows,
  toModelRows,
  type SpendQuery,
  type SpendRow,
} from './spend'
import { providerRetentionMonths } from './provider-retention'
import { contextWindowResidency } from './context-residency'
import { fetchProviderDayDetail } from './provider-day-detail'
import { teammateClaudeWindow, teammateWindowDaily, teammateWindowDailyForProjects, teammateWindowProjects } from './me-usage-window'
import { unitM365ByUnit, unitUsageByUnit, unitUsageFloor, unitUsageTotal } from './usage-unit-daily'

export type ProbeDb = PostgresJsDatabase<Record<string, unknown>>

export interface ProbeCell {
  unit: string
  day: string
  cell: string
  digest: string
  usd: number | null
  data: unknown
}

export interface SampleNote {
  kind: 'teammates' | 'projects'
  month?: string
  of: number
  head: number
  offset: number
  ids: string[]
}

export interface ProbeOutput {
  keys: string[]
  cells: ProbeCell[]
  samples?: SampleNote[]
}

export interface SampleSize {
  teammates: number
  projects: number
}

// why(invariant): the per-person and per-project readers run on a sample the run record names, sized from an estimate (not a measurement) of the run budget at about 1,100 people, with a second person-day comparison after the delete; a run that overruns refuses with "the run budget ran out" and tries again on the next run; the data and the aggregates are proven in full elsewhere.
export const DEFAULT_SAMPLE: SampleSize = { teammates: 60, projects: 20 }

export type LaneProbe = (db: ProbeDb, month: string, keys?: string[], size?: SampleSize) => Promise<ProbeOutput>

export function nextMonthStart(month: string): string {
  const d = new Date(`${month}T00:00:00.000Z`)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10)

export function monthDays(month: string): string[] {
  const out: string[] = []
  const end = nextMonthStart(month)
  for (let d = month; d < end; d = addDays(d, 1)) out.push(d)
  return out
}

const iso = (day: string) => `${day}T00:00:00.000Z`
const monthWindow = (month: string) => ({ startIso: iso(month), endIso: iso(nextMonthStart(month)) })
const dayWindow = (day: string) => ({ startIso: iso(day), endIso: iso(addDays(day, 1)) })

// why(invariant): the canonical form sorts object keys and keeps every number as the reader returned it, so two outputs are equal exactly when the reader gave the same figures, with no per-cell rounding.
export function canon(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v instanceof Set) return [...v].map(String).sort()
    if (v instanceof Map) return [...v.entries()].sort(([a], [b]) => String(a).localeCompare(String(b)))
    if (typeof v === 'bigint') return v.toString()
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    }
    return v
  })
}

export function cellOf(unit: string, day: string, cell: string, data: unknown, usd: number | null = null): ProbeCell {
  return { unit, day, cell, digest: createHash('sha1').update(canon(data)).digest('hex'), usd, data }
}

const sorted = (xs: string[]) => [...new Set(xs)].sort()

function rows<T extends Record<string, unknown>>(r: Iterable<T>): T[] {
  return [...r]
}

async function enumerate(db: ProbeDb, query: SQL): Promise<string[]> {
  return sorted(rows(await db.execute<{ k: string | null }>(query)).flatMap((r) => (r.k ? [r.k] : [])))
}

// why(invariant): the people and projects of a month include those only the live view holds (telemetry with no rollup row yet), because the floor switches their readers to the rollup.
async function monthTeammates(db: ProbeDb, month: string): Promise<string[]> {
  const e = nextMonthStart(month)
  return enumerate(
    db,
    sql`
    SELECT teammate_id::text AS k FROM usage_rollup_daily WHERE day >= ${month}::date AND day < ${e}::date
    UNION SELECT teammate_id::text FROM unaccounted_usage WHERE day >= ${month}::date AND day < ${e}::date
    UNION SELECT teammate_id::text FROM provider_usage_fact WHERE date >= ${month}::date AND date < ${e}::date
    UNION SELECT teammate_id::text FROM v_resolved_usage
           WHERE ts_event >= (${month}::date)::timestamp AT TIME ZONE 'UTC' AND ts_event < (${e}::date)::timestamp AT TIME ZONE 'UTC'`,
  )
}

async function monthProjects(db: ProbeDb, month: string): Promise<string[]> {
  const e = nextMonthStart(month)
  return enumerate(
    db,
    sql`
    SELECT project_id::text AS k FROM usage_rollup_daily WHERE day >= ${month}::date AND day < ${e}::date
    UNION SELECT project_id::text FROM unaccounted_usage WHERE day >= ${month}::date AND day < ${e}::date
    UNION SELECT project_id::text FROM v_resolved_usage
           WHERE ts_event >= (${month}::date)::timestamp AT TIME ZONE 'UTC' AND ts_event < (${e}::date)::timestamp AT TIME ZONE 'UTC'`,
  )
}

async function costOwningUnits(db: ProbeDb, month: string): Promise<string[]> {
  const e = nextMonthStart(month)
  return enumerate(
    db,
    sql`
    SELECT id::text AS k FROM org_unit WHERE is_cost_owning_unit
    UNION SELECT cost_owning_unit_id::text FROM usage_rollup_daily WHERE day >= ${month}::date AND day < ${e}::date`,
  )
}

// why(invariant): the first day of a month and the month itself share a date, so a cell's identity carries its grain (day or month) and a monthly cell can never stand in for the first day's.
function monthGrains(month: string): [string, { from: string; to: string }, 'day' | 'month'][] {
  return [
    ...monthDays(month).map((d): [string, { from: string; to: string }, 'day' | 'month'] => [d, { from: d, to: addDays(d, 1) }, 'day']),
    [month, { from: month, to: nextMonthStart(month) }, 'month'],
  ]
}

const uuidArray = (ids: string[]) => sql`${sql.param(ids)}::text[]::uuid[]`

async function allRegions(db: ProbeDb): Promise<string[]> {
  return enumerate(db, sql`SELECT id::text AS k FROM region`)
}

function keysOf(keys: string[] | undefined, prefix: string): string[] {
  return (keys ?? []).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))
}

const monthNumber = (month: string) => (Number(month.slice(0, 4)) - 2000) * 12 + Number(month.slice(5, 7))

// why(invariant): the sample is the largest spenders first (half of it) and then a window of the rest that moves by its own length each month, so every id outside the top is reached in turn and the same month always names the same sample.
export function pickSample(ranked: readonly string[], size: number, month: string): Omit<SampleNote, 'kind'> {
  const head = Math.min(ranked.length, Math.ceil(size / 2))
  const rest = ranked.slice(head)
  const take = Math.min(rest.length, size - head)
  const offset = rest.length === 0 ? 0 : (monthNumber(month) * Math.max(take, 1)) % rest.length
  const tail = Array.from({ length: take }, (_, i) => rest[(offset + i) % rest.length]!)
  return { of: ranked.length, head, offset, ids: [...ranked.slice(0, head), ...tail] }
}

export function rankBySpend(ids: readonly string[], spend: ReadonlyMap<string, number>): string[] {
  return [...ids].sort((a, b) => (spend.get(b) ?? 0) - (spend.get(a) ?? 0) || a.localeCompare(b))
}

async function spendBy(db: ProbeDb, month: string, column: 'teammate_id' | 'project_id'): Promise<Map<string, number>> {
  const e = nextMonthStart(month)
  const col = sql.raw(column)
  const out = rows(
    await db.execute<{ k: string | null; usd: string }>(
      sql`SELECT ${col}::text AS k, SUM(cost_usd)::text AS usd FROM usage_rollup_daily
           WHERE day >= ${month}::date AND day < ${e}::date AND ${col} IS NOT NULL GROUP BY 1`,
    ),
  )
  return new Map(out.map((r) => [r.k!, Number(r.usd)]))
}

interface Picked {
  all: string[]
  ids: string[]
  keys: string[]
  samples: SampleNote[]
}

async function pickTeammates(db: ProbeDb, month: string, known: string[] | undefined, size: SampleSize): Promise<Picked> {
  if (known) {
    const ids = keysOf(known, 'ts:')
    return { all: keysOf(known, 't:'), ids, keys: [...keysOf(known, 't:').map((t) => `t:${t}`), ...ids.map((t) => `ts:${t}`)], samples: [] }
  }
  const all = await monthTeammates(db, month)
  const note = pickSample(rankBySpend(all, await spendBy(db, month, 'teammate_id')), size.teammates, month)
  return { all, ids: note.ids, keys: [...all.map((t) => `t:${t}`), ...note.ids.map((t) => `ts:${t}`)], samples: [{ kind: 'teammates', ...note }] }
}

async function pickProjects(db: ProbeDb, month: string, known: string[] | undefined, size: SampleSize): Promise<Picked> {
  if (known) {
    const ids = keysOf(known, 'ps:')
    return { all: keysOf(known, 'p:'), ids, keys: [...keysOf(known, 'p:').map((p) => `p:${p}`), ...ids.map((p) => `ps:${p}`)], samples: [] }
  }
  const all = await monthProjects(db, month)
  const note = pickSample(rankBySpend(all, await spendBy(db, month, 'project_id')), size.projects, month)
  return { all, ids: note.ids, keys: [...all.map((p) => `p:${p}`), ...note.ids.map((p) => `ps:${p}`)], samples: [{ kind: 'projects', ...note }] }
}

// why(invariant): ruling on issue 699, point 3: "Below the floor, model and person detail stop ... Arm 2a's own model split is not compared for retired months", and a mix row folds its provenance away, so a model mix is compared at its totals grain (money and tokens), never row by row.
export function mixTotals(rows: readonly object[]): { usd: number; tokens: number } {
  const field = (r: object, k: string): unknown => (r as Record<string, unknown>)[k]
  const money = (r: object) => Number(field(r, 'cost_usd') ?? field(r, 'usd') ?? 0)
  const tokens = (r: object) => Number(field(r, 'tokens') ?? 0)
  return { usd: rows.reduce((a, r) => a + money(r), 0), tokens: rows.reduce((a, r) => a + tokens(r), 0) }
}


// why(invariant): ruling on issue 699, point 3 excludes model grain, so a model series is compared as the money of each day, and moving spend between models on a day changes nothing.
export function dayTotals(rows: readonly { day: string; cost_usd: string }[]): { day: string; usd: number }[] {
  const by = new Map<string, number>()
  for (const r of rows) by.set(r.day, (by.get(r.day) ?? 0) + Number(r.cost_usd))
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, usd]) => ({ day, usd: Math.round(usd * 1e9) / 1e9 }))
}

// why(invariant): the person-day probe calls the real window readers a person's pages call, on the live path (no gate) and on the rollup path (a gate that settles the whole month), so a figure the live view would answer differently once the lane is gone shows up here.
export const probePersonDay: LaneProbe = async (db, month, known, size = DEFAULT_SAMPLE) => {
  const picked = await pickTeammates(db, month, known, size)
  const teammates = picked.ids
  const win = monthWindow(month)
  const last = addDays(nextMonthStart(month), -1)
  const gate = { settledThrough: last, todayUtc: nextMonthStart(month) }
  const cells: ProbeCell[] = []
  for (const id of teammates) {
    for (const [path, g] of [['live', null], ['rollup', gate]] as const) {
      const w = await teammateWindowDaily(db, id, win, g)
      cells.push(cellOf(id, month, `window-daily|${path}`, { ...w, days: undefined }, w.totalUsd))
      for (const d of w.days) cells.push(cellOf(id, d.day, `window-daily|${path}|day`, d, d.costUsd))
      const mix = await completeTeammateModelMix(db, id, win, g)
      cells.push(cellOf(id, month, `model-mix|${path}`, mixTotals(mix.rows), mix.totalUsd))
      const projects = await teammateWindowProjects(db, id, win, g)
      cells.push(cellOf(id, month, `window-projects|${path}`, projects))
      const forProjects = await teammateWindowDailyForProjects(db, id, win, projects.map((p) => p.projectId), g)
      cells.push(cellOf(id, month, `window-daily-for-projects|${path}`, forProjects))
      const claude = await teammateClaudeWindow(db, id, win, { from: month, to: last }, g)
      cells.push(cellOf(id, month, `claude-surfaces|${path}`, { activeDays: claude.activeDays, surfaces: claude.surfaces }))
    }
  }
  for (const id of teammates) {
    cells.push(cellOf(id, month, 'teammate-project-spend', await completeTeammateProjectSpend(db, id, win)))
  }
  return { keys: picked.keys, cells, samples: picked.samples }
}

export const probeProjects: LaneProbe = async (db, month, known, size = DEFAULT_SAMPLE) => {
  const pickedProjects = await pickProjects(db, month, known, size)
  const projects = pickedProjects.ids
  const everyProject = pickedProjects.all
  const win = monthWindow(month)
  const cells: ProbeCell[] = []
  for (const [name, opts] of [['live', {}], ['page', ONE_PROJECT_PAGE]] as const) {
    for (const id of projects) {
      const query: SpendQuery = { scope: { projectIds: [id], read: opts }, window: win }
      const exactDays = (rows: readonly SpendRow[]) => dayTotals(rows.map((r) => ({ day: r.dims.day ?? '', cost_usd: String(r.usd) })))
      const mix = toModelRows((await spendModelMix(db, query)).rows)
      const own = mixTotals(mix)
      cells.push(cellOf(id, month, `project-model-mix|${name}`, own, own.usd))
      const one = await completeOneProjectSpend(db, id, win, opts)
      cells.push(cellOf(id, month, `project-spend|${name}`, one, one.costUsd))
      cells.push(cellOf(id, month, `project-people|${name}`, await completeProjectPeople(db, id, win, opts)))
      cells.push(cellOf(id, month, `project-tagged-days|${name}`, await spendTaggedDays(db, query)))
      cells.push(cellOf(id, month, `project-activity|${name}`, toKindRows((await spendByActivity(db, query)).rows)))
      cells.push(cellOf(id, month, `project-model-series|${name}`, exactDays((await spendModelSeries(db, query))[0]!.rows)))
      cells.push(cellOf(id, month, `project-model-series-pair|${name}`, (await spendModelSeries(db, query, [win, win])).map((r) => exactDays(r.rows))))
      const { series, taggedDays } = await spendModelSeriesWithTaggedDays(db, query, win, win)
      cells.push(cellOf(id, month, `project-series-tagged|${name}`, [exactDays(series[0].rows), exactDays(series[1].rows), taggedDays]))
      const members = await completeProjectSpendByMember(db, id, win, opts)
      cells.push(cellOf(id, month, `project-members|${name}`, members, members.reduce((a, m) => a + m.costUsd, 0)))
      cells.push(cellOf(id, month, `project-copilot-surfaces|${name}`, surfaceLines((await spendBySurface(db, query, { totalsOnly: true })).rows)))
    }
  }
  for (const id of projects) {
    cells.push(cellOf(id, month, 'project-lane-exclusions', await completeProjectMemberLaneExclusions(db, id, win)))
    cells.push(cellOf(id, month, 'project-assigned-freshness', await projectAssignedFreshness(db, id, win)))
  }
  const basisNow = new Date(Date.parse(`${nextMonthStart(month)}T00:00:00.000Z`) - 1).toISOString()
  cells.push(cellOf('all', month, 'project-totals-basis', await projectTotalsBasis(db, basisNow, win)))
  cells.push(cellOf('all', month, 'project-cost-cells', await completeProjectCostCells(db, everyProject, win)))
  cells.push(cellOf('all', month, 'project-totals-freshness', await projectTotalsFreshness(db, everyProject, win)))
  for (const source of ['view', 'rollup'] as const) {
    cells.push(cellOf('all', month, `project-axis|${source}`, await completeProjectAxisSpend(db, win, { scope: sql`TRUE`, source })))
    cells.push(cellOf('all', month, `project-axis-population|${source}`, await completeProjectAxisPopulation(db, win, { scope: sql`TRUE`, source })))
  }
  const all = await completeProjectSpend(db, win, { projectIds: null })
  for (const [id, totals] of [...all.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    cells.push(cellOf(id, month, 'project-totals|all', totals, totals.costUsd))
  }
  for (const d of monthDays(month)) {
    const daily = await completeProjectDailySpend(db, dayWindow(d), { projectIds: null })
    for (const [id, list] of [...daily.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      cells.push(cellOf(id, d, 'project-daily', list, list.reduce((a, x) => a + x.costUsd, 0)))
    }
  }
  return { keys: pickedProjects.keys, cells, samples: pickedProjects.samples }
}

export const probeUnitUsage: LaneProbe = async (db, month, known) => {
  const units = known ? keysOf(known, 'u:') : await costOwningUnits(db, month)
  const regions = known ? keysOf(known, 'r:') : await allRegions(db)
  const ids = uuidArray(units)
  const cells: ProbeCell[] = []
  const grains = monthGrains(month)
  for (const [day, w, grain] of grains) {
    for (const r of rows(await db.execute<{ unit_id: string; usd: string; as_of: string | null }>(unitUsageByUnit(ids, w)))) {
      cells.push(cellOf(r.unit_id, day, `unit-usage|${grain}`, r, Number(r.usd)))
    }
    for (const r of rows(await db.execute<Record<string, unknown>>(unitM365ByUnit(ids, w)))) {
      cells.push(cellOf(String(r.unit_id), day, `unit-m365|${grain}`, r, Number(r.usd)))
    }
    const [company] = rows(await db.execute<{ usd: string }>(unitUsageTotal(null, w)))
    cells.push(cellOf('company', day, `unit-total|${grain}`, company, Number(company?.usd ?? 0)))
    for (const region of regions) {
      const [row] = rows(await db.execute<{ usd: string }>(unitUsageTotal(region, w)))
      cells.push(cellOf(region, day, `region-total|${grain}`, row, Number(row?.usd ?? 0)))
    }
  }
  const [floor] = rows(await db.execute<Record<string, unknown>>(unitUsageFloor(ids)))
  cells.push(cellOf('all-units', month, 'unit-usage-floor', floor))
  return { keys: [...units.map((u) => `u:${u}`), ...regions.map((r) => `r:${r}`)], cells }
}

export const probeBilled: LaneProbe = async (db, month) => {
  const cells: ProbeCell[] = []
  const grains = monthGrains(month)
  for (const [day, w, grain] of grains) {
    const platform = await billedByUnit(db, w, { kind: 'platform' })
    for (const r of platform) cells.push(cellOf(r.unitId ?? '-', day, `billed|${r.tool}|${r.costClass}|${r.grain}|${grain}`, r, r.amountUsd))
    for (const p of [null, 'anthropic', 'github'] as const) {
      cells.push(cellOf('company', day, `billed-total|${p ?? 'all'}|${grain}`, await billedTotal(db, w, p)))
    }
  }
  const w = { from: month, to: nextMonthStart(month) }
  cells.push(cellOf('company', month, 'billed-monthly', await billedMonthly(db, w)))
  cells.push(cellOf('company', month, 'billed-anthropic-daily', await billedAnthropicDaily(db, w)))
  cells.push(cellOf('company', month, 'billed-microsoft-monthly', await billedMicrosoftMonthly(db, w)))
  cells.push(cellOf('company', month, 'microsoft-signed', await microsoftSigned(db, month)))
  return { keys: [], cells }
}

export const probeMonthFloor: LaneProbe = async (db, month) => ({
  keys: [],
  cells: [cellOf('all', month, 'usage-month-floor', { floor: await usageMonthFloor(db) })],
})

export const probeUnitModelMix: LaneProbe = async (db, month, known) => {
  const units = known ? keysOf(known, 'u:') : await costOwningUnits(db, month)
  const win = monthWindow(month)
  const cells: ProbeCell[] = []
  for (const unit of units) {
    for (const axis of COST_CENTRE_DRILL_AXES) {
      const r = await fetchCostCentreBurnDrivers(db, unit, win, axis, 0)
      const own = mixTotals(r.rows)
      cells.push(cellOf(unit, month, `unit-drivers|${axis}`, axis === 'model' ? own : r, axis === 'model' ? own.usd : r.headlineUsd))
    }
  }
  for (const unit of units) {
    const h = await fetchCostCentreHeroes(db, unit, win, 0)
    cells.push(cellOf(unit, month, 'unit-heroes', h, h.budgets.headlineUsd))
  }
  cells.push(cellOf('all', month, 'unit-project-residuals', await completeCostCentreProjectResiduals(db, units, win)))
  return { keys: units.map((u) => `u:${u}`), cells }
}

// why(invariant): the total-only readers are called with the whole-company scope and the month as their window, for the sampled people and projects of the month, so a figure they would answer differently without the lane differs here.
export const probeTotalOnly: LaneProbe = async (db, month, known, size = DEFAULT_SAMPLE) => {
  const pickedPeople = await pickTeammates(db, month, known, size)
  const pickedProjects = await pickProjects(db, month, known, size)
  const teammates = pickedPeople.ids
  const projects = pickedProjects.ids
  const win = monthWindow(month)
  const cells: ProbeCell[] = []
  const last = nextMonthStart(month)
  const asOf = new Date(Date.parse(`${last}T00:00:00.000Z`) - 1)
  cells.push(cellOf('all', month, 'snapshot-delta', await reportingSnapshotDelta(db, month)))
  cells.push(cellOf('all', month, 'ab-decomposition', await computeAbDecomposition(db, win)))
  for (const id of projects) {
    cells.push(cellOf(id, month, 'chargeback-series', await fetchProjectChargebackSeries(db, id, win)))
    cells.push(cellOf(id, month, 'chargeback-contributors', await fetchProjectChargebackContributors(db, id, win)))
  }
  cells.push(cellOf('all', month, 'chargeback-cells', await fetchProjectChargebackCells(db, pickedProjects.all, win)))
  for (const id of teammates) {
    cells.push(cellOf(id, month, 'teammate-token-sheet', await fetchTeammateTokenSheet(db, wholeCompanyUsage, id, win)))
    cells.push(cellOf(id, month, 'teammate-contribution', await fetchTeammateContribution(db, wholeCompanyUsage, id, win)))
    cells.push(cellOf(id, month, 'my-tool-project-spend', await myToolProjectSpend(db, id, win, null, { withM365: true })))
    cells.push(cellOf(id, month, 'my-claude-quota-spend', await myClaudeQuotaSpend(db, id, win, null)))
    cells.push(cellOf(id, month, 'my-tool-gaps', await getMyToolGaps(db, id, asOf)))
    cells.push(cellOf(id, month, 'my-declared-personal', await getMyDeclaredPersonal(db, id, asOf)))
    cells.push(cellOf(id, month, 'my-usage', await getMyUsage(db, id, asOf)))
    cells.push(cellOf(id, month, 'in-scope-row', await subjectHasInScopeRow(db, wholeCompanyUsage, id, win)))
    cells.push(cellOf(id, month, 'unallocated-summary', await getUnallocatedSummary(db, id, win.startIso, 0, win.endIso)))
  }
  return { keys: [...pickedPeople.keys, ...pickedProjects.keys], cells, samples: [...pickedPeople.samples, ...pickedProjects.samples] }
}

export type BelowFloor = (after: ProbeOutput) => string | null

const expectedNote = () => providerDetailNote(providerRetentionMonths())

function stated(cell: ProbeCell, ok: boolean, what: string): string | null {
  return ok ? null : `${what} for ${cell.unit} ${cell.day} (${cell.cell}) does not stop at the floor with the stated note`
}

// why(invariant): a reader that stops at the floor is proven by its own below-floor answer: the stated note and no split, never a partial figure.
export const probeBilledAxisFloor: LaneProbe = async (db, month) => {
  const win = monthWindow(month)
  const cells: ProbeCell[] = []
  for (const axis of BILLED_AXES) {
    const r = await fetchBilledAxis(db, sql`TRUE`, win, axis)
    cells.push(
      cellOf('company', month, `billed-axis|${axis}`, {
        rows: r.rows.length,
        headlineUsd: r.headlineUsd,
        note: r.billedLane.detailNote ?? null,
        retired: r.billedLane.detailRetired ?? false,
      }),
    )
  }
  return { keys: [], cells }
}

export const probeTierExposureFloor: LaneProbe = async (db, month) => {
  const e = await fetchTierExposure(db, wholeCompanyFinance, monthWindow(month))
  return {
    keys: [],
    cells: [
      cellOf('company', month, 'tier-exposure', {
        banded: e.providers.map((p) => p.bandedSpendUsd),
        note: e.detailNote ?? null,
        retired: e.detailRetired ?? false,
      }),
    ],
  }
}

// why(invariant): the pooled GitHub account list of the finance trust page reads the lane rows themselves and clamps at the floor, so a retired month answers an empty list.
export const probeFinanceTrustFloor: LaneProbe = async (db, month) => {
  const e = await fetchFinanceTrustExtras(db as never, month, nextMonthStart(month))
  return { keys: [], cells: [cellOf('company', month, 'finance-trust-github', { accounts: e.github.length })] }
}

// why(invariant): ruling A-0032: context spend, the web-search count and the provider day detail stop at the floor like the billed drivers axis and tier exposure, so each is proven by its own below-floor answer (the note and no figure), not by a before and after comparison.
export const probeContextFloor: LaneProbe = async (db, month, known, size = DEFAULT_SAMPLE) => {
  const picked = await pickTeammates(db, month, known, size)
  const teammates = picked.ids
  const last = addDays(nextMonthStart(month), -1)
  const cells: ProbeCell[] = []
  for (const id of teammates) {
    const r = await contextWindowResidency(db, id, { from: month, to: last })
    cells.push(
      cellOf(id, month, 'context-residency', { total: r.totalUsd, segments: r.segments.length, remainder: r.remainder !== null, note: r.detailNote ?? null }),
    )
  }
  return { keys: picked.keys, cells, samples: picked.samples }
}

export const probeClaudeWindowFloor: LaneProbe = async (db, month, known, size = DEFAULT_SAMPLE) => {
  const picked = await pickTeammates(db, month, known, size)
  const teammates = picked.ids
  const last = addDays(nextMonthStart(month), -1)
  const cells: ProbeCell[] = []
  for (const id of teammates) {
    const r = await teammateClaudeWindow(db, id, monthWindow(month), { from: month, to: last }, null)
    cells.push(cellOf(id, month, 'claude-web-searches', { searches: r.webSearches, note: r.webSearchesNote }))
  }
  return { keys: picked.keys, cells, samples: picked.samples }
}

const DAY_DETAIL_RECORDS_PER_MONTH = 50

export const probeDayDetailFloor: LaneProbe = async (db, month, known) => {
  const e = nextMonthStart(month)
  const records = known
    ? keysOf(known, 'd:')
    : rows(
        await db.execute<{ k: string }>(sql`
          SELECT u.id::text || '/' || u.teammate_id::text AS k FROM unaccounted_usage u
           WHERE u.day >= ${month}::date AND u.day < ${e}::date AND u.teammate_id IS NOT NULL
             AND ${m365RowBuiltSql(sql`u.tool`)}
           ORDER BY u.id LIMIT ${DAY_DETAIL_RECORDS_PER_MONTH}`),
      ).map((r) => r.k)
  const cells: ProbeCell[] = []
  for (const rec of records) {
    const [id, teammate] = rec.split('/') as [string, string]
    const d = await fetchProviderDayDetail(db, teammate, id, { gate: 'built' })
    cells.push(
      cellOf(teammate, month, `day-detail|${id}`, {
        state: d?.detail_state ?? null,
        note: d?.detail_note ?? null,
        rows: d?.by_model.length ?? 0,
        amountKept: d ? d.by_model[0]?.cost_usd === d.unallocated_cost_usd : false,
        providerCost: d?.provider_cost_usd ?? null,
        tokenTypes: d?.by_token_type.length ?? 0,
      }),
    )
  }
  return { keys: records.map((r) => `d:${r}`), cells }
}

function belowFloorCells(after: ProbeOutput, ok: (data: Record<string, unknown>) => boolean, what: string): string | null {
  for (const c of after.cells) {
    const bad = stated(c, ok(c.data as Record<string, unknown>), what)
    if (bad) return bad
  }
  return null
}

export const belowFloorBilledAxis: BelowFloor = (after) =>
  belowFloorCells(after, (d) => d.rows === 0 && d.headlineUsd === 0 && d.note === expectedNote() && d.retired === true, 'the billed drivers axis')

export const belowFloorTierExposure: BelowFloor = (after) =>
  belowFloorCells(
    after,
    (d) => (d.banded as number[]).every((b) => b === 0) && d.note === expectedNote() && d.retired === true,
    'the model tier card',
  )

export const belowFloorFinanceTrust: BelowFloor = (after) =>
  belowFloorCells(after, (d) => d.accounts === 0, 'the pooled GitHub account list')

export const belowFloorContext: BelowFloor = (after) =>
  belowFloorCells(
    after,
    (d) => d.total === null && d.segments === 0 && d.remainder === false && d.note === expectedNote(),
    'the context-window split',
  )

export const belowFloorClaudeWindow: BelowFloor = (after) =>
  belowFloorCells(after, (d) => d.searches === null && d.note === expectedNote(), 'the web-search count')

export const belowFloorDayDetail: BelowFloor = (after) =>
  belowFloorCells(
    after,
    (d) => d.state === 'retired' && d.note === expectedNote() && d.rows === 1 && d.amountKept === true && d.providerCost === null && d.tokenTypes === 0,
    'the provider detail of a person-day',
  )

export interface PersonDayMismatch {
  teammateId: string
  day: string
  liveUsd: string
  floorUsd: string
  cells: number
}

// why(invariant): every person's amounts are proven by one grouped comparison per range of the two stores at person and day grain, the live view the lane feeds against the rollup the floor path reads, so money that moved between two people of one Business Unit shows even when every total is equal; it is not a copy of any reader's logic.
export async function comparePersonDays(db: ProbeDb, from: string, end: string): Promise<PersonDayMismatch | null> {
  const found = rows(
    await db.execute<{ teammate_id: string; day: string; live_usd: string; floor_usd: string; cells: string }>(sql`
      WITH live AS (
        SELECT (ts_event AT TIME ZONE 'UTC')::date AS day, teammate_id, SUM(cost_usd) AS usd
          FROM v_resolved_usage
         WHERE ts_event >= (${from}::date)::timestamp AT TIME ZONE 'UTC' AND ts_event < (${end}::date)::timestamp AT TIME ZONE 'UTC'
         GROUP BY 1, 2
      ), floor_path AS (
        SELECT day, teammate_id, SUM(cost_usd) AS usd FROM usage_rollup_daily
         WHERE day >= ${from}::date AND day < ${end}::date GROUP BY 1, 2
      ), diff AS (
        SELECT COALESCE(l.day, f.day) AS day, COALESCE(l.teammate_id, f.teammate_id) AS teammate_id,
               COALESCE(l.usd, 0) AS live_usd, COALESCE(f.usd, 0) AS floor_usd
          FROM live l FULL JOIN floor_path f ON f.day = l.day AND f.teammate_id = l.teammate_id
      )
      SELECT teammate_id::text, day::text, live_usd::text, floor_usd::text, (count(*) OVER ())::text AS cells
        FROM diff WHERE round(live_usd, 2) IS DISTINCT FROM round(floor_usd, 2)
       ORDER BY abs(live_usd - floor_usd) DESC, day, teammate_id LIMIT 1`),
  )
  const r = found[0]
  return r ? { teammateId: r.teammate_id, day: r.day, liveUsd: r.live_usd, floorUsd: r.floor_usd, cells: Number(r.cells) } : null
}
