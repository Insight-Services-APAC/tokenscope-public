// why(invariant): what-ifs on one Business Unit's forecast, computed on the server from loadUnitForecast plus the unit's own projects; nothing is stored and nothing changes anywhere.

// why(invariant): the bars hold the billed forecast, so only changes to billed spend move them; the Microsoft limit is shown beside them because Microsoft dollars are indicative and are never in the budget line.

// why(rbac): the caller clamps the unit id to the viewer's own units; every statement here names that one unit id.

// why(perf): loadUnitForecast uses up to 8 statements; this adds exactly one more.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  LIMIT_CAPS_USD,
  MODEL_SHARES,
  MORE_PEOPLE,
  PEOPLE_TOOLS,
  UNIT_CHANGES_NOTE,
  changeKey,
  type PeopleTool,
  type UnitChange,
  type UnitChangeChoice,
  type UnitChangeOffer,
  type UnitChangeSeriesMonth,
  type UnitChanges,
} from '../../shared/ai-budget/unit-changes'
import type { UnitForecast } from '../../shared/ai-budget/unit-forecast'
import { monthShort } from '../../shared/format/month-words'
import type { ServerClock } from '../../shared/reports/clock'
import { projectLastDaySql } from '../projects/end-date'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { usageOfFamily } from '../../shared/usage/provider-capabilities'
import { rollupLive } from '../usage/m365-lane'
import { frontierSaving } from '../usage/insights'
import { loadUnitForecast } from './unit-forecast'
import { addMonths } from './forecast-loader'
import { placedInUnit } from './usage-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const round2 = (n: number): number => Math.round(n * 100) / 100
const whole = (n: number): string => `$${Math.round(Math.abs(n)).toLocaleString('en-US')}`
const monthWord = (month: string): string => monthShort(Number(month.slice(5, 7))) ?? month
const TOOL_WORD: Record<PeopleTool, string> = { anthropic: 'Claude Code', github: 'GitHub Copilot' }
const MIX_MONTHS = 3
const MAX_ENDING = 5

export class UnitChangesUnitMissing extends Error {}

export interface FrontierProject {
  name: string
  managers: string[]
}

export interface EndingProject {
  projectId: string
  name: string
  lastDay: string
  monthlyUsd: number
  frontierSavingMonthlyUsd: number
}

export interface LimitCap {
  capUsd: number
  people: number
  worthUsd: number
}

export interface UnitChangeFacts {
  unitName: string
  frontierProjects: FrontierProject[]
  ending: EndingProject[]
  limit: { month: string; caps: LimitCap[]; people: number } | 'unpriced' | null
}

export interface FactsRow {
  unit_name: string | null
  frontier: { name: string; managers: string[] }[] | null
  ending: { id: string; name: string; last_day: string; usd: string; frontier_cells: { tool: string; model: string; usd: string }[] }[] | null
  limit: { total: number; unpriced: boolean; caps: { cap: string; people: number; worth: string }[] } | null
}

// why(perf): the unit name, the frontier projects with their managers, the projects ending and the Microsoft limit counts come back in one statement; the limit part reads the same policy_read row as limitRead and runs only while Microsoft is on.
async function readFacts(
  tx: Tx,
  a: { unitId: string; clock: ServerClock; frontierModels: string[]; window: { from: string; to: string }; endBefore: string; limitMonth: string | null },
): Promise<FactsRow | null> {
  const { unitId, clock, window } = a
  const limitFrom = a.limitMonth ? `${a.limitMonth}-01` : null
  const limitTo = a.limitMonth ? `${addMonths(a.limitMonth, 1)}-01` : null
  const limitCtes = a.limitMonth
    ? sql`, per AS (
      SELECT pd.teammate_id,
             SUM(round(pd.credits * COALESCE(public.m365_credit_usd(pd.day), 0), 6)) AS usd,
             bool_or(pd.credits > 0 AND public.m365_credit_usd(pd.day) IS NULL) AS unpriced
        FROM m365_person_day pd
       WHERE pd.cost_owning_unit_id = ${unitId}::uuid AND pd.day >= ${limitFrom}::date AND pd.day < ${limitTo}::date
       GROUP BY pd.teammate_id
      HAVING SUM(pd.credits) > 0
    ), caps AS (
      SELECT c.cap,
             COUNT(*) FILTER (WHERE per.usd >= c.cap::numeric)::int AS people,
             COALESCE(SUM(GREATEST(per.usd - c.cap::numeric, 0)), 0) AS worth,
             COUNT(per.teammate_id)::int AS total,
             COALESCE(bool_or(per.unpriced), FALSE) AS unpriced
        FROM unnest(${sql.param(LIMIT_CAPS_USD.map(String))}::text[]) AS c(cap)
        LEFT JOIN per ON TRUE
       GROUP BY c.cap
    )`
    : sql``
  const limitCol = a.limitMonth
    ? sql`(SELECT CASE WHEN COALESCE((SELECT m.read_at IS NOT NULL AND m.policies <> 'denied' FROM m365_policy_read m WHERE m.key = 'policy'), FALSE)
                  AND EXISTS (SELECT 1 FROM m365_tenant t WHERE t.disconnected_at IS NULL)
                  THEN jsonb_build_object('total', MAX(k.total), 'unpriced', bool_or(k.unpriced),
                    'caps', jsonb_agg(jsonb_build_object('cap', k.cap, 'people', k.people, 'worth', k.worth::text) ORDER BY k.cap::numeric))
                END
             FROM caps k)`
    : sql`NULL::jsonb`
  const rows = await tx.execute<FactsRow & Record<string, unknown>>(sql`
    WITH frontier_cells AS (
      SELECT r.project_id, r.tool, r.model, SUM(r.cost_usd) AS usd
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.day >= ${window.from}::date AND r.day < ${window.to}::date
         AND ${usageOfFamily('claude', sql`r.tool`)} AND r.project_id IS NOT NULL
         AND r.model = ANY(${sql.param(a.frontierModels)}::text[])
       GROUP BY r.project_id, r.tool, r.model
    ), frontier_all AS (
      SELECT project_id, SUM(usd) AS usd FROM frontier_cells GROUP BY project_id
    ), frontier AS (
      SELECT project_id, usd FROM frontier_all ORDER BY usd DESC, project_id LIMIT 2
    ), spend AS (
      SELECT r.project_id, SUM(r.cost_usd) AS usd
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.day >= ${window.from}::date AND r.day < ${window.to}::date
         AND r.tool <> ${M365_COPILOT_TOOL} AND r.project_id IS NOT NULL
       GROUP BY r.project_id
    ), ending AS (
      SELECT p.id::text AS id, p.display_name AS name, ${projectLastDaySql(sql`p.end_date`)}::text AS last_day, s.usd,
             COALESCE((SELECT jsonb_agg(jsonb_build_object('tool', fc.tool, 'model', fc.model, 'usd', fc.usd::text))
                         FROM frontier_cells fc WHERE fc.project_id = s.project_id), '[]'::jsonb) AS frontier_cells
        FROM spend s JOIN project p ON p.id = s.project_id
       WHERE ${projectLastDaySql(sql`p.end_date`)} >= ${clock.today}::date
         AND ${projectLastDaySql(sql`p.end_date`)} < ${a.endBefore}::date AND s.usd > 0
       ORDER BY s.usd DESC, p.id
       LIMIT ${MAX_ENDING}
    )${limitCtes}
    SELECT (SELECT display_name FROM org_unit WHERE id = ${unitId}::uuid AND is_cost_owning_unit) AS unit_name,
           (SELECT COALESCE(jsonb_agg(jsonb_build_object('name', p.display_name, 'managers', ARRAY(
                     SELECT COALESCE(t.display_name, t.email) FROM project_assignment pa JOIN teammate t ON t.id = pa.teammate_id
                      WHERE pa.project_id = f.project_id AND pa.role = 'manager' AND pa.effective @> ${clock.now}::timestamptz ORDER BY 1)
                  ) ORDER BY f.usd DESC, f.project_id), '[]'::jsonb)
              FROM frontier f JOIN project p ON p.id = f.project_id) AS frontier,
           (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'last_day', e.last_day, 'usd', e.usd::text, 'frontier_cells', e.frontier_cells) ORDER BY e.usd DESC, e.id), '[]'::jsonb) FROM ending e) AS ending,
           ${limitCol} AS "limit"`)
  return [...rows][0] ?? null
}

export function endingProjects(rows: NonNullable<FactsRow['ending']>, gaps: Readonly<Record<string, number>>): EndingProject[] {
  return rows.map((e) => ({
    projectId: e.id,
    name: e.name,
    lastDay: e.last_day,
    monthlyUsd: round2(Number(e.usd) / MIX_MONTHS),
    frontierSavingMonthlyUsd: round2(frontierSaving(e.frontier_cells.map((c) => ({ tool: c.tool, model: c.model, cost_usd: Number(c.usd) })), gaps) / MIX_MONTHS),
  }))
}

function limitOf(row: FactsRow['limit'], month: string): UnitChangeFacts['limit'] {
  if (!row || row.total === 0) return null
  if (row.unpriced) return 'unpriced'
  return { month, people: row.total, caps: row.caps.map((c) => ({ capUsd: Number(c.cap), people: c.people, worthUsd: round2(Number(c.worth)) })) }
}

interface Effect {
  key: string
  from: string
  monthlyUsd: number
  // why(invariant): a project ending removes its frontier spend too, each model with its own gap, so a model share is worked out on the priced saving that is left, never on spend already gone nor on the mix before it went.
  savingGoneUsd?: number
  modelShare?: number
}

function monthStartAfter(lastDay: string, months: string[]): string | null {
  return months.find((m) => `${m}-01` > lastDay) ?? null
}

function endLabel(lastDay: string, today: string): string {
  const d = `${Number(lastDay.slice(8, 10))} ${monthWord(lastDay.slice(0, 7))}`
  return lastDay.slice(0, 4) === today.slice(0, 4) ? d : `${d} ${lastDay.slice(0, 4)}`
}

function choicesOf(applied: ReadonlySet<string>, list: Omit<UnitChangeChoice, 'on'>[]): UnitChangeChoice[] {
  return list.map((c) => ({ ...c, on: applied.has(c.value) }))
}

function whoOfFrontier(projects: readonly FrontierProject[]): string {
  const named = projects.flatMap((p) => p.managers.slice(0, 1).map((m) => `${m} (${p.name})`))
  if (named.length > 0) return `The managers of the projects with the most frontier-model spend: ${named.join(' and ')}. Guidance to their teams.`
  if (projects.length > 0) return `${projects.map((p) => p.name).join(' and ')} ${projects.length === 1 ? 'has' : 'have'} no manager named; the Business Unit owner raises it with the teams.`
  return 'No project holds the frontier-model spend, so there is no project manager to ask.'
}

export function composeChanges(args: {
  forecast: UnitForecast
  facts: UnitChangeFacts
  chosen: readonly UnitChange[]
  unitId: string
}): UnitChanges {
  const { forecast, facts, chosen, unitId } = args
  const cur = forecast.month.month
  const today = forecast.month.today
  const next = forecast.months.next
  const nextMonths = next.map((n) => n.month)
  const offers: UnitChangeOffer[] = []
  const known = new Set<string>()
  const appliedKeys = new Set(chosen.map(changeKey))

  const mix = forecast.modelMix
  const frontier = mix?.frontierMonthlyUsd ?? 0
  const ratio = mix?.cheaperModelPriceRatio ?? null
  const pricedShare = mix && mix.frontierUsd > 0 ? Math.min(1, mix.pricedFrontierUsd / mix.frontierUsd) : 0
  // why(invariant): work moves pro rata across the frontier models, and spend on a model the rate card does not price saves nothing, so the cut per frontier dollar is the priced share times the priced gap.
  const cut = ratio === null ? 0 : pricedShare * (1 - ratio)
  const savingMonthly = frontier * cut
  const modelNote = 'Claude only: GitHub Copilot spend carries no model, so it is not in this figure.'
  if (mix && frontier > 0 && ratio !== null && cut > 0) {
    const choices = MODEL_SHARES.map((s) => ({
      value: `model:${s}`,
      label: `${s}% of frontier-model work`,
      monthlyUsd: -round2(frontier * (s / 100) * cut),
      people: null,
    }))
    choices.forEach((c) => known.add(c.value))
    const unpriced = pricedShare < 1 ? ` ${whole(frontier * (1 - pricedShare))} a month of it is on models with no rate line, not counted.` : ''
    offers.push({
      key: 'model-share',
      kind: 'model-share',
      title: `Move work from ${mix.topFrontierModel ?? 'the frontier model'} to a cheaper model`,
      detail: `${whole(frontier)} a month of Claude work ran on frontier models over the last ${MIX_MONTHS} complete months.${unpriced} A cheaper model costs about ${Math.round(ratio * 100)}% as much per token. ${modelNote}`,
      who: whoOfFrontier(facts.frontierProjects),
      fromMonth: nextMonths[0] ?? null,
      inBars: true,
      choices: choicesOf(appliedKeys, choices),
      unavailable: null,
    })
  } else {
    offers.push({
      key: 'model-share',
      kind: 'model-share',
      title: 'Move work to a cheaper model',
      detail: modelNote,
      who: '',
      fromMonth: null,
      inBars: true,
      choices: [],
      unavailable: !mix
        ? 'No Claude work in the last 3 complete months.'
        : frontier <= 0
          ? 'No frontier-model Claude work in the last 3 complete months.'
          : (mix.notPriced ?? 'The rate card prices no cheaper model below the frontier models.'),
    })
  }

  for (const p of facts.ending) {
    const from = monthStartAfter(p.lastDay, nextMonths)
    if (from === null) continue
    const value = `end:${p.projectId}`
    known.add(value)
    offers.push({
      key: value,
      kind: 'project-end',
      title: `${p.name} ends on ${endLabel(p.lastDay, today)}`,
      detail: `Its people spent about ${whole(p.monthlyUsd)} a month here over the last ${MIX_MONTHS} complete months, at the usage rate. That spend stops after its last day.`,
      who: "Already in the project's dates.",
      fromMonth: from,
      inBars: true,
      choices: choicesOf(appliedKeys, [{ value, label: `${p.name} ends`, monthlyUsd: -round2(p.monthlyUsd), people: null }]),
      unavailable: null,
    })
  }

  const peopleChoices: Omit<UnitChangeChoice, 'on'>[] = []
  for (const tool of PEOPLE_TOOLS) {
    const typical = forecast.typicalPerActivePersonUsd.find((t) => t.tool === tool && t.people > 0)
    if (!typical) continue
    for (const n of MORE_PEOPLE) peopleChoices.push({ value: `people:${tool}:${n}`, label: `${n} more on ${TOOL_WORD[tool]}`, monthlyUsd: round2(n * typical.medianUsd), people: n })
  }
  peopleChoices.forEach((c) => known.add(c.value))
  const typicalWords = forecast.typicalPerActivePersonUsd
    .filter((t) => t.people > 0)
    .map((t) => `${whole(t.medianUsd)} on ${TOOL_WORD[t.tool as PeopleTool] ?? t.tool}`)
  offers.push({
    key: 'more-people',
    kind: 'more-people',
    title: 'More people start on an AI tool',
    detail:
      peopleChoices.length > 0
        ? `At this Business Unit's typical spend per active person a month (the median over the last ${MIX_MONTHS} complete months): ${typicalWords.join(', ')}. Usage at the usage rate; it does not add seat fees.`
        : '',
    who: 'The Business Unit owner.',
    fromMonth: nextMonths[0] ?? null,
    inBars: true,
    choices: choicesOf(appliedKeys, peopleChoices),
    unavailable: peopleChoices.length > 0 ? null : 'No one in this Business Unit was active on Claude Code or GitHub Copilot in the last 3 complete months.',
  })

  if (facts.limit !== null) {
    const lim = facts.limit
    const unpriced = lim === 'unpriced'
    offers.push({
      key: 'microsoft-limit',
      kind: 'microsoft-limit',
      title: 'A Microsoft limit per person',
      detail: unpriced
        ? 'Microsoft has no credit price for that month yet, so the worth cannot be worked out.'
        : `By ${monthWord(lim.month)} credits for ${lim.people} ${lim.people === 1 ? 'person' : 'people'}, at the credit price. Microsoft dollars are indicative and are not in this budget line, so this does not move the bars. A person hits a limit when their month reaches it.`,
      who: "Set in Microsoft's admin centre.",
      fromMonth: null,
      inBars: false,
      choices: unpriced
        ? []
        : lim.caps.map((c) => ({ value: `limit:${c.capUsd}`, label: `${whole(c.capUsd)} a person`, monthlyUsd: 0 - c.worthUsd, people: c.people, on: false })),
      unavailable: unpriced ? 'No credit price for the last complete month.' : null,
    })
  }

  const applied = chosen.filter((c) => known.has(changeKey(c)))
  const effects: Effect[] = []
  for (const o of offers) {
    if (!o.inBars) continue
    for (const c of o.choices) {
      if (!c.on) continue
      const from = o.fromMonth ?? nextMonths[0] ?? ''
      if (o.kind === 'model-share') effects.push({ key: c.value, from, monthlyUsd: c.monthlyUsd, modelShare: Number(c.value.slice('model:'.length)) / 100 })
      else if (o.kind === 'project-end') effects.push({ key: c.value, from, monthlyUsd: c.monthlyUsd, savingGoneUsd: facts.ending.find((e) => `end:${e.projectId}` === c.value)?.frontierSavingMonthlyUsd ?? 0 })
      else effects.push({ key: c.value, from, monthlyUsd: c.monthlyUsd })
    }
  }

  const series: UnitChangeSeriesMonth[] = [
    ...forecast.months.past.map((p) => ({ month: p.month, kind: 'actual' as const, actualUsd: p.actualUsd, ...(p.spendIncomplete ? { spendIncomplete: true as const } : {}), baseUsd: null, withChangesUsd: null, budgetUsd: p.budgetUsd })),
    ...next.map((n) => {
      const live = effects.filter((e) => e.from !== '' && n.month >= e.from)
      const savingLeft = Math.max(0, savingMonthly - live.reduce((a, e) => a + (e.savingGoneUsd ?? 0), 0))
      const delta = live.reduce((a, e) => a + (e.modelShare !== undefined ? -round2(savingLeft * e.modelShare) : e.monthlyUsd), 0)
      return {
        month: n.month,
        kind: 'forecast' as const,
        actualUsd: null,
        baseUsd: n.baseForecastUsd,
        withChangesUsd: n.baseForecastUsd === null ? null : round2(Math.max(0, n.baseForecastUsd + delta)),
        budgetUsd: n.budgetUsd,
      }
    }),
  ]

  const forecastReason = next.every((n) => n.baseForecastUsd === null)
    ? (forecast.incomplete[0]?.reason ?? 'There is not enough billed history yet.')
    : null

  return {
    unit: { id: unitId, name: facts.unitName },
    month: cur,
    today,
    sentence: sentenceOf(facts.unitName, series.filter((s) => s.kind === 'forecast'), effects.length > 0, forecastReason),
    forecast: { available: forecastReason === null, reason: forecastReason },
    series,
    offers,
    applied: applied.map(changeKey),
    anyOn: effects.length > 0,
    note: UNIT_CHANGES_NOTE,
  }
}

export function sentenceOf(unit: string, months: readonly UnitChangeSeriesMonth[], anyOn: boolean, noForecast: string | null): string {
  if (noForecast !== null) return `There is no forecast for ${unit} yet. ${noForecast}`
  const last = monthWord(months.at(-1)!.month)
  const withBudget = months.filter((m) => m.budgetUsd !== null && m.baseUsd !== null)
  const lastBudgeted = monthWord(withBudget.at(-1)?.month ?? months.at(-1)!.month)
  const partial = withBudget.length < months.length ? ` Only ${withBudget.length} of the ${months.length} months have a budget.` : ''
  if (withBudget.length === 0) {
    const known = months.filter((m) => m.baseUsd !== null)
    const mean = known.reduce((a, m) => a + (m.baseUsd as number), 0) / Math.max(1, known.length)
    const base = `${unit} has no monthly budget to compare with. Without change it runs about ${whole(mean)} a month to ${last}.`
    if (!anyOn) return `${base} Switch on a change to see what it does.`
    const wk = known.filter((m) => m.withChangesUsd !== null)
    const wm = wk.reduce((a, m) => a + (m.withChangesUsd as number), 0) / Math.max(1, wk.length)
    return `${base} With the changes switched on, about ${whole(wm)} a month.`
  }
  const over = (m: UnitChangeSeriesMonth, v: number | null): number => (v === null || m.budgetUsd === null ? 0 : v - m.budgetUsd)
  const baseOver = withBudget.filter((m) => over(m, m.baseUsd) > 0)
  let first: string
  if (baseOver.length === 0) {
    first = `Without change ${unit} stays inside its budget to ${lastBudgeted}.${partial}`
  } else {
    const peak = baseOver.reduce((a, m) => (over(m, m.baseUsd) >= over(a, a.baseUsd) ? m : a))
    const every = baseOver.length === withBudget.length
    const when = every ? `every month to ${lastBudgeted}` : `in ${listMonths(baseOver.map((m) => m.month))}`
    first = `Without change ${unit} runs over budget ${when}, by ${whole(over(peak, peak.baseUsd))} in ${monthWord(peak.month)}.${partial}`
  }
  if (!anyOn) return `${first} Switch on a change to see what it does.`
  const from = withBudget.find((m) => m.withChangesUsd !== m.baseUsd)?.month ?? withBudget[0]!.month
  const after = withBudget.filter((m) => m.month >= from)
  const worst = Math.max(...after.map((m) => over(m, m.withChangesUsd)))
  const word = monthWord(from)
  if (worst <= 0) return `${first} The changes switched on keep it inside its budget from ${word}.`
  if (baseOver.length === 0) return `${first} The changes switched on take it over budget from ${word}, by up to ${whole(worst)} a month.`
  const baseWorstAfter = Math.max(...after.map((m) => over(m, m.baseUsd)))
  if (worst >= baseWorstAfter) return `${first} The changes switched on do not bring it back inside its budget.`
  return `${first} The changes switched on bring it to within ${whole(worst)} of its budget from ${word}.`
}

function listMonths(months: readonly string[]): string {
  const w = months.map(monthWord)
  return w.length <= 1 ? (w[0] ?? '') : `${w.slice(0, -1).join(', ')} and ${w.at(-1)}`
}

export async function loadUnitChanges(tx: Tx, a: { unitId: string; clock: ServerClock; chosen: readonly UnitChange[]; microsoftOn: boolean }): Promise<UnitChanges> {
  const { unitId, clock } = a
  const forecast = await loadUnitForecast(tx, { unitId, clock })
  const cur = clock.today.slice(0, 7)
  const frontierModels = (forecast.modelMix?.rows ?? []).filter((r) => r.tier === 'frontier').map((r) => r.model)
  const window = forecast.modelMix?.window ?? { from: `${addMonths(cur, -MIX_MONTHS)}-01`, to: `${cur}-01` }
  const limitMonth = a.microsoftOn ? addMonths(cur, -1) : null
  const row = await readFacts(tx, { unitId, clock, frontierModels, window, endBefore: `${addMonths(cur, 4)}-01`, limitMonth })
  if (!row || row.unit_name === null) throw new UnitChangesUnitMissing()
  const limit = limitMonth ? limitOf(row.limit, limitMonth) : null
  const facts: UnitChangeFacts = {
    unitName: row.unit_name,
    frontierProjects: (row.frontier ?? []).map((f) => ({ name: f.name, managers: f.managers })),
    ending: endingProjects(row.ending ?? [], forecast.modelMix?.frontierGaps ?? {}),
    limit,
  }
  return composeChanges({ forecast, facts, chosen: a.chosen, unitId })
}
