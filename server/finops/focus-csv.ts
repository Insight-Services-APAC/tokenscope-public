import {
  DOLLAR_LEVERS,
  LEVER_NAMES,
  RANGE_LOW_FACTOR,
  type UsdRange,
} from '../../shared/finops/levers'
import type { LicenceLeverRow } from '../../shared/finops/opportunities'
import { shiftUtcDay } from '../../shared/reports/clock'
import { csvEscape } from '../utils/csv-escape'
import { leverHigh, personRowsForList, type PersonLeverRow } from './opportunities'
import { leverWindow } from './snapshot'

export const FOCUS_COLUMNS = [
  'ChargePeriodStart',
  'ChargePeriodEnd',
  'BillingCurrency',
  'ProviderName',
  'ServiceName',
  'ServiceCategory',
  'SubAccountName',
  'EffectiveCost',
  'x_Lever',
  'x_LeverName',
  'x_SavingsLowUsdMonthly',
  'x_SavingsHighUsdMonthly',
  'x_Person',
  'x_Note',
] as const

const LICENCE_PROVIDER: Record<LicenceLeverRow['lever'], { provider: string; service: string }> = {
  'github-copilot-seats': { provider: 'GitHub', service: 'GitHub Copilot' },
  'm365-copilot-seats': { provider: 'Microsoft', service: 'Microsoft 365 Copilot' },
}

const OVERLAP_NOTE = 'Levers overlap, do not add; the combined row is the total.'
const PERSON_NOTE = 'Spend is counted once, in the Business Unit rows.'
const usd = (v: number) => v.toFixed(2)

interface Entity {
  unit: string
  person: string
  spend: number
  levers: Map<string, number>
  combined: number
}

const UNPLACED = 'Not placed in a Business Unit'

const toEntity = (r: PersonLeverRow, person: string): Entity => ({
  unit: r.unit_name ?? UNPLACED,
  person,
  spend: Number(r.spend_usd),
  levers: new Map(DOLLAR_LEVERS.map((l) => [l, leverHigh(r, l)])),
  combined: Number(r.combined_high_usd),
})

function addInto(into: Entity, e: Entity): void {
  into.spend += e.spend
  into.combined += e.combined
  for (const [k, v] of e.levers) into.levers.set(k, (into.levers.get(k) ?? 0) + v)
}

// why(invariant): the export carries one row set per Business Unit, keyed by unit id because two units may share a name.
function unitEntities(rows: PersonLeverRow[]): Entity[] {
  const byUnit = new Map<string, Entity>()
  for (const r of rows) {
    const key = r.unit_id ?? ''
    const e = toEntity(r, '')
    const cur = byUnit.get(key)
    if (cur) addInto(cur, e)
    else byUnit.set(key, e)
  }
  return [...byUnit.values()].sort((a, b) => b.combined - a.combined || a.unit.localeCompare(b.unit))
}

// why(perf): named rows are the screen's own list, the largest opportunities up to its limit, so an export stays bounded however many people the organisation has.
export function focusEntities(rows: PersonLeverRow[]): Entity[] {
  const units = unitEntities(rows)
  const listed = new Set(personRowsForList(rows).map((p) => p.teammateId))
  const people = rows
    .filter((r) => listed.has(r.teammate_id))
    .sort(
      (a, b) =>
        Number(b.combined_high_usd) - Number(a.combined_high_usd) || a.name.localeCompare(b.name),
    )
    .map((r) => toEntity(r, r.name))
  return [...units, ...people]
}

export function focusCsv(input: {
  leverDay: string
  rows: PersonLeverRow[]
  licence: LicenceLeverRow[]
  peoplePending?: number
}): string {
  const { firstDay } = leverWindow(input.leverDay)
  const start = `${firstDay}T00:00:00Z`
  const end = `${shiftUtcDay(input.leverDay, 1)}T00:00:00Z`
  const line = (cells: string[]) => cells.map(csvEscape).join(',')
  const low = (high: number) => high * RANGE_LOW_FACTOR
  const out = [FOCUS_COLUMNS.join(',')]
  const pending = input.peoplePending ?? 0
  if (pending > 0)
    out.push(
      line([
        start,
        end,
        'USD',
        '',
        '',
        '',
        '',
        usd(0),
        'incomplete',
        'Figures incomplete',
        '',
        '',
        '',
        `Savings for ${pending} ${pending === 1 ? 'person are' : 'people are'} not worked out yet; these figures leave them out.`,
      ]),
    )
  // why(invariant): EffectiveCost carries each dollar of spend once, on a Business Unit's combined row, so summing the column gives the spend; lever and person rows carry zero.
  for (const e of focusEntities(input.rows)) {
    const base = (cost: number) => [
      start,
      end,
      'USD',
      'Multiple',
      'AI coding assistants',
      'AI and Machine Learning',
      e.unit,
      usd(cost),
    ]
    for (const lever of DOLLAR_LEVERS) {
      const high = e.levers.get(lever) ?? 0
      if (high <= 0) continue
      out.push(
        line([
          ...base(0),
          lever,
          LEVER_NAMES[lever],
          usd(low(high)),
          usd(high),
          e.person,
          OVERLAP_NOTE,
        ]),
      )
    }
    out.push(
      line([
        ...base(e.person ? 0 : e.spend),
        'combined',
        'All practice levers, overlap removed',
        usd(low(e.combined)),
        usd(e.combined),
        e.person,
        e.person ? PERSON_NOTE : '',
      ]),
    )
  }
  for (const l of input.licence) {
    if (!l.range) continue
    const p = LICENCE_PROVIDER[l.lever]
    const r: UsdRange = l.range
    out.push(
      line([
        start,
        end,
        'USD',
        p.provider,
        p.service,
        'AI and Machine Learning',
        '',
        usd(r.high),
        l.lever,
        l.name,
        usd(r.low),
        usd(r.high),
        '',
        `${l.idleSeats ?? 0} idle seats`,
      ]),
    )
  }
  return out.join('\n') + '\n'
}
