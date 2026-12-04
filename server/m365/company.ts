import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { CHARGED_FUNDING_CLASSES, prepaidRunout, type RunoutResult } from './runout'
import { livePrices, priceFor, type M365Price } from './prices'
import { connectedTenant, readStates, type M365ReadState } from './tenant'
import { readRunoutInputs } from '../workers/m365-credits-pull'
import { addDays } from './days'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface M365Day {
  day: string
  state: 'provisional' | 'complete' | 'missing' | 'unavailable' | 'not-read'
  credits: number | null
}

export interface M365CompanyMonth {
  connected: boolean
  month: string
  days: M365Day[]
  services: Array<{ serviceId: string; credits: number }>
  serviceCredits: number
  missingDays: string[]
  provisionalDays: string[]
  funding: Array<{ fundingClass: string; credits: number; charged: boolean }>
  otherFundingClasses: string[]
  chargeback: {
    credits: number
    usd: number | null
    incomplete: string[]
    repricedOn: string | null
  }
  serviceMinusFunding: number | null
  runout: RunoutResult | null
  balance: { day: string | null; prepaidRemaining: number | null }
  seats: M365Seats | null
  reads: M365ReadState[]
}

export interface M365Seats {
  readAt: string
  reportRefreshDate: string | null
  licencesReadAt: string | null
  seats: number | null
  idle: number | null
  idleIsEstimate: boolean
  namesHidden: boolean
  notInTokenScope: number | null
  monthlyUsd: number | null
  idleMonthlyUsd: number | null
}

const monthStart = (month: string) => `${month}-01`
const nextMonthStart = (month: string) => {
  const d = new Date(`${month}-01T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + 1)
  return d.toISOString().slice(0, 10)
}

export async function companyMonth(db: Db, month: string, today: string): Promise<M365CompanyMonth> {
  const lastDay = addDays(today, -1)
  const end = nextMonthStart(month) <= today ? addDays(nextMonthStart(month), -1) : lastDay
  const [tenant, reads] = await Promise.all([connectedTenant(db), readStates(db)])
  // why(invariant): Disconnect keeps the stored figures for a reconnect, but no reader shows them while no tenant is connected.
  if (tenant === null) return notConnectedMonth(month, reads)
  const [prices, dayResult, serviceResult, fundingResult, inputs] = await Promise.all([
    livePrices(db),
    db.execute<{ day: string; state: M365Day['state']; credits: string | null }>(sql`
      SELECT d.day::text AS day, d.state,
             CASE WHEN d.state IN ('provisional', 'complete') THEN coalesce(sum(u.credits), 0)::text END AS credits
        FROM m365_service_day d LEFT JOIN m365_service_usage u ON u.day = d.day
       WHERE d.day >= ${monthStart(month)}::date AND d.day < ${nextMonthStart(month)}::date
       GROUP BY d.day, d.state`),
    db.execute<{ service_id: string; credits: string }>(sql`
      SELECT u.service_id, sum(u.credits)::text AS credits
        FROM m365_service_usage u JOIN m365_service_day d ON d.day = u.day AND d.state IN ('provisional', 'complete')
       WHERE u.day >= ${monthStart(month)}::date AND u.day < ${nextMonthStart(month)}::date
       GROUP BY u.service_id ORDER BY sum(u.credits) DESC, u.service_id`),
    db.execute<{ funding_class: string; credits: string }>(sql`
      SELECT funding_class, credits::text AS credits FROM m365_funding_month WHERE month = ${monthStart(month)}::date ORDER BY funding_class`),
    month === today.slice(0, 7) ? readRunoutInputs(db, today) : Promise.resolve(null),
  ])

  const byDay = new Map([...dayResult].map((r) => [r.day, r]))
  const days: M365Day[] = []
  for (let d = monthStart(month); d <= end; d = addDays(d, 1)) {
    const r = byDay.get(d)
    days.push({ day: d, state: r?.state ?? 'not-read', credits: r?.credits == null ? null : Number(r.credits) })
  }

  const services = [...serviceResult].map((r) => ({ serviceId: r.service_id, credits: Number(r.credits) }))
  const serviceCredits = services.reduce((a, s) => a + s.credits, 0)

  const fundingRows = [...fundingResult]
  const charged = new Set<string>(CHARGED_FUNDING_CLASSES)
  const funding = fundingRows.map((r) => ({ fundingClass: r.funding_class, credits: Number(r.credits), charged: charged.has(r.funding_class) }))

  const chargeback = companyChargeback(funding, prices, month)

  let runout: RunoutResult | null = null
  let balance: M365CompanyMonth['balance'] = { day: null, prepaidRemaining: null }
  if (inputs) {
    runout = prepaidRunout(inputs)
    balance = { day: inputs.balanceDay, prepaidRemaining: inputs.prepaidRemaining }
  }

  const fundingTotal = funding.reduce((a, f) => a + f.credits, 0)
  return {
    connected: true,
    month,
    days,
    services,
    serviceCredits,
    missingDays: days.filter((d) => d.state === 'missing' || d.state === 'unavailable' || d.state === 'not-read').map((d) => d.day),
    provisionalDays: days.filter((d) => d.state === 'provisional').map((d) => d.day),
    funding,
    otherFundingClasses: funding.filter((f) => !f.charged).map((f) => f.fundingClass),
    chargeback,
    serviceMinusFunding: funding.length ? serviceCredits - fundingTotal : null,
    runout,
    balance,
    seats: await companySeats(db, prices, month),
    reads,
  }
}

export function notConnectedMonth(month: string, reads: M365ReadState[]): M365CompanyMonth {
  return {
    connected: false,
    month,
    days: [],
    services: [],
    serviceCredits: 0,
    missingDays: [],
    provisionalDays: [],
    funding: [],
    otherFundingClasses: [],
    chargeback: { credits: 0, usd: null, incomplete: ['Microsoft 365 is not connected'], repricedOn: null },
    serviceMinusFunding: null,
    runout: null,
    balance: { day: null, prepaidRemaining: null },
    seats: null,
    reads,
  }
}

export function companyChargeback(
  funding: ReadonlyArray<{ fundingClass: string; credits: number; charged: boolean }>,
  prices: readonly M365Price[],
  month: string,
): M365CompanyMonth['chargeback'] {
  if (funding.length === 0) return { credits: 0, usd: null, incomplete: ['no funding report for the month yet'], repricedOn: null }
  let credits = 0
  let usd = 0
  let missingPrice = false
  let repricedOn: string | null = null
  for (const f of funding) {
    if (!f.charged) continue
    credits += f.credits
    const p = priceFor(prices, 'credit', month, f.fundingClass)
    if (!p) {
      missingPrice = true
      continue
    }
    usd += f.credits * p.usdPerUnit
    if (repricedOn === null || p.setAt > repricedOn) repricedOn = p.setAt
  }
  return missingPrice
    ? { credits, usd: null, incomplete: ['no credit price for the month'], repricedOn }
    : { credits, usd, incomplete: [], repricedOn }
}

async function companySeats(db: Db, prices: readonly M365Price[], month: string): Promise<M365Seats | null> {
  const [readRows, aggRows] = await Promise.all([
    db.execute<{ read_at: string; report_refresh_date: string | null; names_hidden: boolean; active_28d: number; licences_read_at: string | null }>(sql`
      SELECT to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS read_at, report_refresh_date::text AS report_refresh_date, names_hidden, active_28d,
             to_char(licences_read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS licences_read_at
        FROM m365_seat_read`),
    db.execute<{ seats: number; idle: number | null; not_in: number }>(sql`
      SELECT coalesce(sum(seats), 0)::int AS seats,
             CASE WHEN bool_or(idle IS NULL) THEN NULL ELSE sum(idle)::int END AS idle,
             coalesce(sum(seats) FILTER (WHERE org_unit_id IS NULL), 0)::int AS not_in
        FROM m365_seat_unit`),
  ])
  const [read] = [...readRows]
  const [agg] = [...aggRows]
  if (!read) return null
  if (read.licences_read_at === null) {
    return {
      readAt: read.read_at,
      reportRefreshDate: read.report_refresh_date,
      licencesReadAt: null,
      seats: null,
      idle: null,
      idleIsEstimate: false,
      namesHidden: read.names_hidden,
      notInTokenScope: null,
      monthlyUsd: null,
      idleMonthlyUsd: null,
    }
  }
  const seats = Number(agg?.seats ?? 0)
  const namesHidden = read.names_hidden
  const idle = namesHidden ? Math.max(0, seats - Number(read.active_28d)) : agg?.idle == null ? null : Number(agg.idle)
  const p = priceFor(prices, 'seat', month)
  return {
    readAt: read.read_at,
    reportRefreshDate: read.report_refresh_date,
    licencesReadAt: read.licences_read_at,
    seats,
    idle,
    idleIsEstimate: namesHidden,
    namesHidden,
    notInTokenScope: Number(agg?.not_in ?? 0),
    monthlyUsd: p ? seats * p.usdPerUnit : null,
    idleMonthlyUsd: p && idle !== null ? idle * p.usdPerUnit : null,
  }
}
