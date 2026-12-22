import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  DOLLAR_LEVERS,
  FINOPS_MIN_GROUP,
  FOLDED_UNITS_NAME,
  LEVER_NAMES,
  LICENCE_LEVER_NAMES,
  PRACTICE_LEVERS,
  RANGE_LOW_FACTOR,
  WINDOW_TO_MONTH,
  anomalyTone,
  cacheHitTone,
  modelFitTone,
  rangeFromHigh,
  type DollarLever,
  type LicenceLever,
  type UsdRange,
} from '../../shared/finops/levers'
import type {
  FinopsClock,
  FinopsKpis,
  FrontierPricing,
  HistoryPoint,
  LicenceLeverRow,
  OpportunitiesBody,
  PersonFinding,
  PersonRow,
  PracticeLeverRow,
  ProjectRow,
  UnitRow,
} from '../../shared/finops/opportunities'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { notPricedText } from '../usage/insights'
import { isPreviewOn } from '../db/preview-features'
import { unusedSeats } from '../governance/unused-seats'
import { livePrices, priceFor } from '../m365/prices'
import { seatReadState, seatUnits } from '../m365/seats'
import { GOV_FINOPS_NAMED_PEOPLE, resolveGovernanceSetting } from '../utils/governance-settings'
import { measuredSavings } from './campaign-links'
import { leverWindow, pendingPersonIds } from './snapshot'

type Db = PostgresJsDatabase<typeof schema>

export const HISTORY_DAYS = 90
export const PEOPLE_LIST_LIMIT = 100
const GITHUB_IDLE_DAYS = 30

export async function namedPeopleOn(db: Db): Promise<boolean> {
  return (await resolveGovernanceSetting(db, GOV_FINOPS_NAMED_PEOPLE)) === 1
}

export async function latestLeverDay(db: Db, settledThrough: string): Promise<string | null> {
  const [row] = [
    ...(await db.execute<{ day: string | null }>(sql`
      SELECT max(day)::text AS day FROM finops_lever_run WHERE day <= ${settledThrough}::date
    `)),
  ]
  return row?.day ?? null
}

export function finopsClock(clock: ServerClock, leverDay: string | null): FinopsClock {
  return {
    today: clock.today,
    settledThrough: clock.settledThrough,
    leverDay,
    windowStart: leverDay ? leverWindow(leverDay).firstDay : null,
  }
}

export interface PersonLeverRow extends Record<string, unknown> {
  teammate_id: string
  name: string
  unit_id: string | null
  unit_name: string | null
  spend_usd: string
  r1_high_usd: string
  r2_high_usd: string
  r3_high_usd: string
  r4_high_usd: string
  r5_high_usd: string
  r9_high_usd: string
  combined_high_usd: string
  practice_levers: string[]
  prompt_tokens: string | null
  cache_read_tokens: string | null
  classified_usd: string | null
  frontier_usd: string | null
  active_days: number | null
  day_spends_usd: string[] | null
  anomaly_usd: string | null
  trial_started: boolean
  frontier_findings: PersonFinding[] | null
}

export const FRONTIER_FINDINGS = sql`jsonb_path_query_array(f.findings, '$[*] ? (@.id == "frontier-overreliance" || @.id == "subagents-on-frontier")')`

// why(rls): RLS is inert on the owner connection, so the region filter is written here; the FinOps role reads the whole organisation by design.
async function personRows(db: Db, day: string, regionId: string | null): Promise<PersonLeverRow[]> {
  return [
    ...(await db.execute<PersonLeverRow>(sql`
      SELECT f.teammate_id::text AS teammate_id,
             coalesce(nullif(trim(t.display_name), ''), t.email) AS name,
             c.cost_owning_unit_id::text AS unit_id, c.cost_owning_unit_name AS unit_name,
             f.spend_usd::text AS spend_usd,
             f.r1_high_usd::text AS r1_high_usd, f.r2_high_usd::text AS r2_high_usd, f.r3_high_usd::text AS r3_high_usd,
             f.r4_high_usd::text AS r4_high_usd, f.r5_high_usd::text AS r5_high_usd, f.r9_high_usd::text AS r9_high_usd,
             f.combined_high_usd::text AS combined_high_usd, f.practice_levers,
             f.prompt_tokens::text AS prompt_tokens, f.cache_read_tokens::text AS cache_read_tokens,
             f.classified_usd::text AS classified_usd, f.frontier_usd::text AS frontier_usd,
             f.active_days, f.day_spends_usd::text[] AS day_spends_usd, f.anomaly_usd::text AS anomaly_usd,
             EXISTS (SELECT 1 FROM insight_trial it WHERE it.teammate_id = f.teammate_id) AS trial_started,
             ${FRONTIER_FINDINGS} AS frontier_findings
        FROM finops_lever_day f
        JOIN teammate t ON t.id = f.teammate_id
        LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
       WHERE f.day = ${day}::date AND f.project_id IS NULL
         AND ${regionId === null ? sql`true` : sql`t.region_id = ${regionId}::uuid`}
    `)),
  ]
}

const n = (v: string | number | null | undefined) => (v === null || v === undefined ? 0 : Number(v))

export function leverHigh(row: PersonLeverRow, lever: DollarLever): number {
  return n(row[`${lever.toLowerCase()}_high_usd` as keyof PersonLeverRow] as string)
}

export function mainLever(row: PersonLeverRow): DollarLever | null {
  let best: DollarLever | null = null
  let bestUsd = 0
  for (const lever of DOLLAR_LEVERS) {
    const usd = leverHigh(row, lever)
    if (usd > bestUsd) {
      best = lever
      bestUsd = usd
    }
  }
  return best
}

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]!
}

export function kpisOf(rows: PersonLeverRow[]): FinopsKpis {
  let prompt = 0
  let cacheRead = 0
  let classified = 0
  let frontier = 0
  let anomaly = 0
  let spend = 0
  let days = 0
  const daySpends: number[] = []
  for (const r of rows) {
    prompt += n(r.prompt_tokens)
    cacheRead += n(r.cache_read_tokens)
    classified += n(r.classified_usd)
    frontier += n(r.frontier_usd)
    anomaly += n(r.anomaly_usd)
    spend += n(r.spend_usd)
    days += n(r.active_days)
    for (const d of r.day_spends_usd ?? []) daySpends.push(Number(d))
  }
  daySpends.sort((a, b) => a - b)
  const cache = prompt > 0 ? cacheRead / prompt : null
  const fit = classified > 0 ? frontier / classified : null
  const anomalyShare = spend > 0 ? anomaly / spend : null
  return {
    cacheHitRate: { value: cache, tone: cache === null ? null : cacheHitTone(cache) },
    modelFit: { value: fit, tone: fit === null ? null : modelFitTone(fit) },
    anomalyShare: {
      value: anomalyShare,
      tone: anomalyShare === null ? null : anomalyTone(anomalyShare),
    },
    costPerDevDay: {
      mean: days > 0 ? spend / days : null,
      p50: percentile(daySpends, 0.5),
      p90: percentile(daySpends, 0.9),
    },
  }
}

const usdWhole = (v: number) =>
  v.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

const FRONTIER_FINDING = { R1: 'frontier-overreliance', R9: 'subagents-on-frontier' } as const

type FrontierRows = readonly Pick<PersonLeverRow, 'frontier_findings'>[]

function frontierPricings(rows: FrontierRows, lever: keyof typeof FRONTIER_FINDING): FrontierPricing[] {
  return rows.flatMap((r) =>
    (r.frontier_findings ?? []).flatMap((f) => (f.id === FRONTIER_FINDING[lever] && f.pricing ? [f.pricing] : [])),
  )
}

// why(invariant): the basis is worked from the frontier spend each person's R1 finding priced, so the gap it quotes is the one behind the bar; spend on models the card does not price is named apart, never averaged into the gap.
export function modelRoutingBasis(rows: PersonLeverRow[]): string | null {
  let priced = 0
  let unpriced = 0
  for (const p of frontierPricings(rows, 'R1')) {
    priced += p.pricedUsd * WINDOW_TO_MONTH
    unpriced += p.unpricedUsd * WINDOW_TO_MONTH
  }
  if (priced <= 0) return null
  const high = rows.reduce((a, r) => a + leverHigh(r, 'R1'), 0)
  const pct = Math.round((Math.min(high, priced) / priced) * 100)
  const rest = unpriced > 0 ? `, plus ${usdWhole(unpriced)} a month on models with no rate line, not counted` : ''
  return `High end assumes all frontier work moves to a cheaper model; low end assumes half. (${usdWhole(priced)} a month of frontier work, ${pct}% cheaper on the rate card${rest})`
}

export function frontierNotPriced(rows: FrontierRows, lever: keyof typeof FRONTIER_FINDING): string | null {
  const pricings = frontierPricings(rows, lever)
  if (!pricings.length || pricings.some((p) => p.pricedUsd > 0)) return null
  const unique = (pick: (p: FrontierPricing) => string[]) => [...new Set(pricings.flatMap(pick))]
  return notPricedText(unique((p) => p.noLineModels), unique((p) => p.noWorkhorseModels))
}

export function practiceLeverRows(rows: PersonLeverRow[]): PracticeLeverRow[] {
  return PRACTICE_LEVERS.map((lever) => {
    const dollar = (DOLLAR_LEVERS as readonly string[]).includes(lever)
    const high = dollar ? rows.reduce((a, r) => a + leverHigh(r, lever as DollarLever), 0) : 0
    const people = rows.filter(
      (r) =>
        (dollar && leverHigh(r, lever as DollarLever) > 0) || r.practice_levers.includes(lever),
    ).length
    const notPriced = lever === 'R1' || lever === 'R9' ? frontierNotPriced(rows, lever) : null
    return {
      lever,
      name: LEVER_NAMES[lever],
      range: dollar && notPriced === null ? rangeFromHigh(high) : null,
      people,
      basis: lever === 'R1' ? modelRoutingBasis(rows) : null,
      notPriced,
    }
  })
}

interface LicenceByUnit {
  lever: LicenceLever
  unitId: string | null
  unitName: string | null
  idle: number
  high: number
}

interface LicenceRead {
  rows: LicenceLeverRow[]
  byUnit: LicenceByUnit[]
}

// why(invariant): the licence levers read the seat lists the Copilot and Microsoft 365 pages already use, with the same idle windows and prices; an unpriced or unread list is shown as unavailable, never $0.
async function licenceLevers(
  db: Db,
  clock: ServerClock,
  regionId: string | null,
): Promise<LicenceRead> {
  const byUnit: LicenceByUnit[] = []
  const rows: LicenceLeverRow[] = []

  const gh = await unusedSeats(db, { now: new Date(clock.now), windowDays: GITHUB_IDLE_DAYS })
  if (gh.seatsTotal === 0) {
    rows.push({
      lever: 'github-copilot-seats',
      name: LICENCE_LEVER_NAMES['github-copilot-seats'],
      range: null,
      idleSeats: null,
      unavailable: 'not-read',
    })
  } else {
    const ids = gh.unused.flatMap((s) => (s.teammateId ? [s.teammateId] : []))
    const placed = new Map<string, { unitId: string | null; unitName: string | null; regionId: string }>()
    if (ids.length) {
      const found = await db.execute<{
        id: string
        unit_id: string | null
        unit_name: string | null
        region_id: string
      }>(sql`
        SELECT t.id::text AS id, c.cost_owning_unit_id::text AS unit_id, c.cost_owning_unit_name AS unit_name, t.region_id::text AS region_id
          FROM teammate t LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
         WHERE t.id = ANY(${sql.param(ids)}::uuid[])
      `)
      for (const r of found)
        placed.set(r.id, { unitId: r.unit_id, unitName: r.unit_name, regionId: r.region_id })
    }
    let idle = 0
    let high = 0
    let priced = true
    for (const seat of gh.unused) {
      const where = seat.teammateId ? placed.get(seat.teammateId) : undefined
      if (regionId !== null && where?.regionId !== regionId) continue
      idle += 1
      if (seat.monthlyCostUsd === null) priced = false
      const usd = seat.monthlyCostUsd ?? 0
      high += usd
      const key = where?.unitId ?? null
      const cur = byUnit.find((b) => b.lever === 'github-copilot-seats' && b.unitId === key)
      if (cur) {
        cur.idle += 1
        cur.high += usd
      } else
        byUnit.push({
          lever: 'github-copilot-seats',
          unitId: key,
          unitName: where?.unitName ?? null,
          idle: 1,
          high: usd,
        })
    }
    if (!priced) byUnit.splice(0, byUnit.length)
    rows.push({
      lever: 'github-copilot-seats',
      name: LICENCE_LEVER_NAMES['github-copilot-seats'],
      range: priced ? rangeFromHigh(high) : null,
      idleSeats: idle,
      unavailable: null,
    })
  }

  const m365On = await isPreviewOn(db, 'm365-copilot')
  const units = m365On ? await seatUnits(db, regionId, { requireRead: true }) : []
  const seatPrice = units.length
    ? priceFor(await livePrices(db), 'seat', clock.today.slice(0, 7))
    : null
  if (!units.length) {
    const state = m365On ? await seatReadState(db) : 'off'
    rows.push({
      lever: 'm365-copilot-seats',
      name: LICENCE_LEVER_NAMES['m365-copilot-seats'],
      range: state === 'read' ? rangeFromHigh(0) : null,
      idleSeats: state === 'read' ? 0 : null,
      unavailable: state === 'read' ? null : state,
    })
  } else {
    const countable = units.every((u) => u.idle !== null)
    const idle = countable ? units.reduce((a, u) => a + (u.idle ?? 0), 0) : null
    const usd = seatPrice?.usdPerUnit ?? null
    if (countable && usd !== null) {
      for (const u of units) {
        if (u.idle)
          byUnit.push({
            lever: 'm365-copilot-seats',
            unitId: u.businessUnitId,
            unitName: u.businessUnitName,
            idle: u.idle,
            high: u.idle * usd,
          })
      }
    }
    rows.push({
      lever: 'm365-copilot-seats',
      name: LICENCE_LEVER_NAMES['m365-copilot-seats'],
      range: idle !== null && usd !== null ? rangeFromHigh(idle * usd) : null,
      idleSeats: idle,
      unavailable: null,
    })
  }
  return { rows, byUnit: byUnit.filter((b) => b.high > 0) }
}

const addRange = (a: UsdRange, high: number): UsdRange => ({
  low: a.low + high * RANGE_LOW_FACTOR,
  high: a.high + high,
})

// why(rbac): with names off, every group under the minimum folds into one row, and while that row holds fewer than the minimum the smallest shown group joins it, so no row describes fewer than five people.
export function foldedGroups(groups: { key: string; people: number }[], namedPeople: boolean): Set<string> {
  const folded = new Set<string>()
  if (namedPeople) return folded
  let inFold = 0
  for (const g of groups)
    if (g.people < FINOPS_MIN_GROUP) {
      folded.add(g.key)
      inFold += g.people
    }
  const shown = groups
    .filter((g) => !folded.has(g.key))
    .sort((a, b) => a.people - b.people || a.key.localeCompare(b.key))
  for (const g of shown) {
    if (inFold === 0 || inFold >= FINOPS_MIN_GROUP) break
    folded.add(g.key)
    inFold += g.people
  }
  return folded
}

// why(invariant): units are built from the same person rows and licence seats as the headline, and small units fold into one row when names are off, so the rows always add up to the headline.
export function unitRows(
  people: PersonLeverRow[],
  licence: LicenceByUnit[],
  namedPeople: boolean,
): UnitRow[] {
  interface Acc {
    unitId: string | null
    name: string
    people: Set<string>
    range: UsdRange
    byLever: Map<string, number>
  }
  const units = new Map<string, Acc>()
  const acc = (unitId: string | null, name: string | null) => {
    const key = unitId ?? ''
    const cur = units.get(key) ?? {
      unitId,
      name: name ?? 'Not placed in a Business Unit',
      people: new Set(),
      range: { low: 0, high: 0 },
      byLever: new Map(),
    }
    units.set(key, cur)
    return cur
  }
  for (const r of people) {
    const u = acc(r.unit_id, r.unit_name)
    u.people.add(r.teammate_id)
    u.range = addRange(u.range, n(r.combined_high_usd))
    for (const lever of DOLLAR_LEVERS)
      u.byLever.set(lever, (u.byLever.get(lever) ?? 0) + leverHigh(r, lever))
  }
  for (const l of licence) {
    const u = acc(l.unitId, l.unitName)
    u.range = addRange(u.range, l.high)
    u.byLever.set(l.lever, (u.byLever.get(l.lever) ?? 0) + l.high)
  }
  const top = (m: Map<string, number>) => {
    let best: string | null = null
    let usd = 0
    for (const [k, v] of m)
      if (v > usd) {
        best = k
        usd = v
      }
    if (!best) return null
    return best in LEVER_NAMES
      ? `${best} ${LEVER_NAMES[best as DollarLever]}`
      : LICENCE_LEVER_NAMES[best as LicenceLever]
  }

  const out: UnitRow[] = []
  const other: Acc = {
    unitId: null,
    name: FOLDED_UNITS_NAME,
    people: new Set(),
    range: { low: 0, high: 0 },
    byLever: new Map(),
  }
  const folded = foldedGroups(
    [...units].map(([key, u]) => ({ key, people: u.people.size })),
    namedPeople,
  )
  let small = 0
  for (const [key, u] of units) {
    const kind = u.unitId === null ? 'unplaced' : 'unit'
    if (folded.has(key)) {
      small += 1
      for (const p of u.people) other.people.add(p)
      other.range = { low: other.range.low + u.range.low, high: other.range.high + u.range.high }
      for (const [k, v] of u.byLever) other.byLever.set(k, (other.byLever.get(k) ?? 0) + v)
      continue
    }
    out.push({
      unitId: u.unitId,
      name: u.name,
      kind,
      people: u.people.size,
      range: u.range,
      topLever: top(u.byLever),
    })
  }
  out.sort((a, b) => b.range.high - a.range.high || a.name.localeCompare(b.name))
  if (small > 0)
    out.push({
      unitId: null,
      name: other.name,
      kind: 'other-small',
      people: other.people.size,
      range: other.range,
      topLever: top(other.byLever),
    })
  return out
}

interface ProjectAggRow extends Record<string, unknown> {
  project_id: string
  code: string
  name: string
  unit_name: string | null
  members: number
  spend_usd: string
  combined_high_usd: string
}

async function projectRows(
  db: Db,
  day: string,
  regionId: string | null,
  namedPeople: boolean,
): Promise<{ rows: ProjectRow[]; hidden: number }> {
  const rows = await db.execute<ProjectAggRow>(sql`
    SELECT p.id::text AS project_id, p.code, p.display_name AS name, ou.display_name AS unit_name,
           count(DISTINCT f.teammate_id)::int AS members,
           sum(f.spend_usd)::text AS spend_usd, sum(f.combined_high_usd)::text AS combined_high_usd
      FROM finops_lever_day f
      JOIN project p ON p.id = f.project_id
      LEFT JOIN org_unit ou ON ou.id = p.cost_owning_unit_id
     WHERE f.day = ${day}::date AND f.project_id IS NOT NULL
       AND ${regionId === null ? sql`true` : sql`p.region_id = ${regionId}::uuid`}
     GROUP BY p.id, p.code, p.display_name, ou.display_name
     ORDER BY sum(f.combined_high_usd) DESC, p.code
  `)
  const out: ProjectRow[] = []
  let hidden = 0
  for (const r of rows) {
    const members = Number(r.members)
    if (!namedPeople && members < FINOPS_MIN_GROUP) {
      hidden += 1
      continue
    }
    out.push({
      projectId: r.project_id,
      code: r.code,
      name: r.name,
      unitName: r.unit_name,
      members,
      spendUsd: n(r.spend_usd),
      range: rangeFromHigh(n(r.combined_high_usd)),
    })
  }
  return { rows: out, hidden }
}

// why(perf): the history line reads the one total each finished day stored, never the person rows behind it.
async function history(db: Db, day: string, regionId: string | null): Promise<HistoryPoint[]> {
  const rows = await db.execute<{ day: string; high: string | null }>(sql`
    SELECT r.day::text AS day,
           ${regionId === null ? sql`r.history->>'total'` : sql`coalesce(r.history->'regions'->>${regionId}, '0')`} AS high
      FROM finops_lever_run r
     WHERE r.day BETWEEN ${shiftUtcDay(day, -(HISTORY_DAYS - 1))}::date AND ${day}::date
     ORDER BY r.day
  `)
  return [...rows].map((r) => ({ day: r.day, ...rangeFromHigh(n(r.high)) }))
}

// why(perf): the switch, the latest snapshot day and the region list are one statement, so the export stays inside the volume gate's statement ceiling.
async function finopsContext(
  db: Db,
  settledThrough: string,
  regionId: string | null,
): Promise<{
  namedPeople: boolean
  leverDay: string | null
  peoplePending: number
  regions: { id: string; name: string }[]
}> {
  const [row] = [
    ...(await db.execute<{
      named: boolean | null
      lever_day: string | null
      pending: number | null
      regions: { id: string; name: string }[] | null
    }>(sql`
      SELECT (SELECT gs.value_numeric = 1 FROM governance_setting gs
                WHERE gs.key = ${GOV_FINOPS_NAMED_PEOPLE} AND gs.scope_type = 'platform') AS named,
             (SELECT max(day)::text FROM finops_lever_run WHERE day <= ${settledThrough}::date) AS lever_day,
             (SELECT count(*)::int
                FROM (${pendingPersonIds(sql`(SELECT max(day) FROM finops_lever_run WHERE day <= ${settledThrough}::date)`)}) p
                JOIN teammate t ON t.id = p.id
               WHERE ${regionId === null ? sql`true` : sql`t.region_id = ${regionId}::uuid`}) AS pending,
             (SELECT json_agg(json_build_object('id', r.id::text, 'name', coalesce(r.display_name, r.code))
                       ORDER BY coalesce(r.display_name, r.code))
                FROM region r) AS regions
    `)),
  ]
  return {
    namedPeople: row?.named === true,
    leverDay: row?.lever_day ?? null,
    peoplePending: Number(row?.pending ?? 0),
    regions: row?.regions ?? [],
  }
}

export function personRowsForList(rows: PersonLeverRow[]): PersonRow[] {
  return rows
    .filter((r) => n(r.combined_high_usd) > 0)
    .sort((a, b) => n(b.combined_high_usd) - n(a.combined_high_usd) || a.name.localeCompare(b.name))
    .slice(0, PEOPLE_LIST_LIMIT)
    .map((r) => ({
      teammateId: r.teammate_id,
      name: r.name,
      unitName: r.unit_name,
      mainLever: mainLever(r),
      range: rangeFromHigh(n(r.combined_high_usd)),
      trialStarted: r.trial_started === true,
    }))
}

export interface OpportunitiesData {
  body: OpportunitiesBody
  people: PersonLeverRow[]
  licence: LicenceLeverRow[]
}

export async function opportunities(
  db: Db,
  clock: ServerClock,
  regionId: string | null,
  opts: { forExport?: boolean } = {},
): Promise<OpportunitiesData> {
  const { namedPeople, leverDay, peoplePending, regions } = await finopsContext(
    db,
    clock.settledThrough,
    regionId,
  )
  const licence = await licenceLevers(db, clock, regionId)
  const people = leverDay ? await personRows(db, leverDay, regionId) : []
  const screen = leverDay !== null && !opts.forExport
  const projects = screen
    ? await projectRows(db, leverDay, regionId, namedPeople)
    : { rows: [], hidden: 0 }
  const hist = screen ? await history(db, leverDay, regionId) : []

  // why(invariant): a campaign's saving is measured over its whole audience, so it is quoted for the organisation only, never cut down to a region.
  const measured = screen && regionId === null ? await measuredSavings(db) : null

  const practiceHigh = people.reduce((a, r) => a + n(r.combined_high_usd), 0)
  const licenceHigh = licence.byUnit.reduce((a, l) => a + l.high, 0)
  const body: OpportunitiesBody = {
    clock: finopsClock(clock, leverDay),
    scope: { regionId, regions },
    namedPeople,
    spendUsd: people.reduce((a, r) => a + n(r.spend_usd), 0),
    peopleCount: people.length,
    peoplePending,
    headline: rangeFromHigh(practiceHigh + licenceHigh),
    history: hist,
    measured,
    kpis: kpisOf(people),
    practiceLevers: practiceLeverRows(people),
    licenceLevers: licence.rows,
    units: unitRows(people, licence.byUnit, namedPeople),
    projects: projects.rows,
    hiddenSmallProjects: projects.hidden,
    people: namedPeople ? personRowsForList(people) : null,
  }
  return { body, people, licence: licence.rows }
}
