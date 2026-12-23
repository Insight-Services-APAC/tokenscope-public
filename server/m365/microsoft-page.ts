import { createError, getHeader, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../auth/rbac'
import { resolveReportAccess } from '../auth/report-scope'
import { isAdminRole } from '../../shared/auth/roles'
import { recordAuditEvent } from '../db/audit'
import type { Session } from '../utils/auth'
import { clientAddress } from '../utils/client-address'
import type { MicrosoftCreditSplit, MicrosoftPageBody } from '../../shared/reports/microsoft-page'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { CLAUDE_CODE_TOOL } from '../../shared/usage/surface'
import { rollupLive } from '../usage/m365-lane'
import { LIVE_PRICES, priceFor, toLivePrice, type LivePriceRow } from './prices'
import { idleWindowStart, IDLE_WINDOW_DAYS, seatHistory, seatSkus, seatUnits } from './seats'
import { ORG_UNITS, seatTree, toOrgUnitNode, type OrgUnitRow } from './seat-tree'
import { addDays, daysInRange } from './days'
import { lastPeopleDaySql, limitCountFor, peopleDaysGivenSql, regionLimitPeople } from './limit-count'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface MicrosoftAccess {
  session: Session
}

// why(rbac): an admin of any region, or an active finance or FinOps report grant, reads the whole company here, names in the downloads included; everyone else is refused. Read afresh on every request, so a revoked grant closes the page.
export async function resolveMicrosoftAccess(event: H3Event, tx: Db): Promise<MicrosoftAccess | null> {
  const session = await requireAuth(event)
  const { grants } = await resolveReportAccess(event, tx, session)
  return isAdminRole(session.role) || grants.finance || grants.finops ? { session } : null
}

export async function microsoftAccess(event: H3Event, tx: Db): Promise<MicrosoftAccess> {
  const access = await resolveMicrosoftAccess(event, tx)
  if (access) return access
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'The Microsoft 365 page is for admins and for people with finance or FinOps report access.',
    },
  })
}

// why(security): a list that names people is recorded in the transaction that reads it, so no named list leaves without its audit row.
export async function auditMicrosoftRead(event: H3Event, tx: Db, session: Session, eventType: string, payload: Record<string, unknown>): Promise<void> {
  await recordAuditEvent(tx, {
    eventType,
    actorTeammateId: session.teammateId,
    payload,
    ipAddress: clientAddress(event) ?? null,
    userAgent: getHeader(event, 'user-agent') ?? null,
  })
}

const usd0 = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`
const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

export interface HeadlineFigures {
  seats: number | null
  idle: number | null
  namesHidden: boolean
  reportRefreshDate: string | null
  idleIsEstimate: boolean
  idleMonthlyUsd: number | null
  limits: { atOrOver: number; onProjectWithBudgetLeft: number } | null
}

function whyIdleUnknown(f: HeadlineFigures): string {
  if (f.namesHidden) return 'Microsoft hides names here, so idle seats cannot be counted'
  if (f.reportRefreshDate === null) return "Microsoft's last usage report was empty, so idle seats cannot be counted"
  return 'idle seats are counted after the next complete directory read'
}

export function microsoftHeadline(f: HeadlineFigures): { headline: string; headlineStrong: string | null } {
  const parts: string[] = []
  let headlineStrong: string | null = null
  if (f.seats === null) parts.push('Copilot seats have not been read yet.')
  else if (f.seats === 0) parts.push('The company has no Copilot seats.')
  else if (f.idle === null) parts.push(`The company has ${plural(f.seats, 'Copilot seat', 'Copilot seats')}; ${whyIdleUnknown(f)}.`)
  else {
    const cost = f.idleMonthlyUsd === null ? '' : `: ${usd0(f.idleMonthlyUsd)} a month`
    const est = f.idleIsEstimate ? ' (an estimate: Microsoft hides names in its usage report)' : ''
    headlineStrong = `${plural(f.idle, 'Copilot seat', 'Copilot seats')} nobody used in ${IDLE_WINDOW_DAYS} days${cost}`
    parts.push(`The company pays for ${headlineStrong}${est}.`)
  }
  if (f.limits) {
    const { atOrOver: k, onProjectWithBudgetLeft: j } = f.limits
    if (k === 0) parts.push("Nobody is at their Microsoft limit by TokenScope's count.")
    else parts.push(`${plural(k, 'person is', 'people are')} at their Microsoft limit by TokenScope's count, and ${j} of them ${j === 1 ? 'is' : 'are'} on projects with budget left.`)
  }
  return { headline: parts.join(' '), headlineStrong }
}

interface HeadRow extends Record<string, unknown> {
  connected: boolean
  report_refresh_date: string | null
  names_hidden: boolean | null
  active_28d: number | null
  licences_read_at: string | null
  seat_report_stale: boolean
  org_units: OrgUnitRow[] | null
  prices: LivePriceRow[] | null
  people_as_of: string | null
  people_days: number
  credits: { assigned: string | number; tagged: string | number; none: string | number } | null
  across: { both: string | number; idle: string | number | null } | null
}

type SeatRead = Pick<HeadRow, 'names_hidden' | 'active_28d' | 'report_refresh_date' | 'licences_read_at' | 'seat_report_stale' | 'org_units' | 'prices'>

// why(perf): the unit tree and the price list travel with the row that asks for them, so the page stays inside its limit of statements.
const SEAT_READ = sql`sr.report_refresh_date::text AS report_refresh_date, sr.names_hidden, sr.active_28d,
             to_char(sr.licences_read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS licences_read_at,
             EXISTS (SELECT 1 FROM m365_read_status rs WHERE rs.read = 'seat_report' AND rs.schema_failed_at IS NOT NULL) AS seat_report_stale,
             (SELECT jsonb_agg(to_jsonb(ou)) FROM (${ORG_UNITS}) ou) AS org_units,
             (SELECT jsonb_agg(to_jsonb(lp)) FROM (${LIVE_PRICES}) lp) AS prices`
const pricesOf = (read: SeatRead) => (read.prices ?? []).map(toLivePrice)

async function seatFigures(tx: Db, usdPerSeat: number | null, read: SeatRead): Promise<MicrosoftPageBody['seats']> {
  if (read.licences_read_at === null) return null
  const units = await seatUnits(tx, null)
  const rows = seatTree((read.org_units ?? []).map(toOrgUnitNode), units, usdPerSeat)
  const total = units.reduce((a, u) => a + u.seats, 0)
  const namesHidden = read.names_hidden === true
  const counted = units.reduce<number | null>((a, u) => (a === null || u.idle === null ? null : a + u.idle), 0)
  const idle = namesHidden ? Math.max(0, total - Number(read.active_28d ?? 0)) : counted
  return {
    total,
    active: idle === null ? null : total - idle,
    idle,
    idleIsEstimate: namesHidden,
    namesHidden,
    usdPerSeat,
    idleMonthlyUsd: usdPerSeat !== null && idle !== null ? idle * usdPerSeat : null,
    reportRefreshDate: read.report_refresh_date,
    licencesReadAt: read.licences_read_at,
    stale: read.seat_report_stale,
    rows,
  }
}

export async function microsoftSeats(tx: Db, month: string): Promise<MicrosoftPageBody['seats']> {
  const [read] = [
    ...(await tx.execute<SeatRead & { connected: boolean }>(sql`
      SELECT ${SEAT_READ},
             EXISTS (SELECT 1 FROM m365_tenant WHERE disconnected_at IS NULL) AS connected
        FROM m365_seat_read sr`)),
  ]
  if (!read?.connected) return null
  return await seatFigures(tx, priceFor(pricesOf(read), 'seat', month)?.usdPerUnit ?? null, read)
}

export async function microsoftPage(tx: Db, clock: { today: string; now: string }): Promise<MicrosoftPageBody> {
  const { today } = clock
  const month = today.slice(0, 7)
  const monthStart = `${month}-01`
  const lastDay = addDays(today, -1)
  // why(perf): one statement carries every scalar this page needs; the scalars are separate subqueries so each keeps its own index path.
  const [head] = [
    ...(await tx.execute<HeadRow>(sql`
      SELECT EXISTS (SELECT 1 FROM m365_tenant WHERE disconnected_at IS NULL) AS connected,
             ${SEAT_READ},
             ${lastPeopleDaySql(monthStart, lastDay)} AS people_as_of,
             ${peopleDaysGivenSql(monthStart, lastDay)} AS people_days,
             (SELECT jsonb_build_object(
                'assigned', COALESCE(SUM(r.credits) FILTER (WHERE r.basis = 'assigned'), 0),
                'tagged', COALESCE(SUM(r.credits) FILTER (WHERE r.basis IN ('own-tag', 'own-default') OR (r.basis = 'before-basis' AND r.project_id IS NOT NULL)), 0),
                'none', COALESCE(SUM(r.credits) FILTER (WHERE r.basis = 'none' OR (r.basis = 'before-basis' AND r.project_id IS NULL)), 0))
                FROM ${rollupLive} r
               WHERE r.tool = ${M365_COPILOT_TOOL} AND r.day >= ${monthStart}::date AND r.day <= ${lastPeopleDaySql(monthStart, lastDay)}::date) AS credits,
             (SELECT jsonb_build_object('both', count(*),
                'idle', CASE WHEN sr.names_hidden OR sr.report_refresh_date IS NULL OR sr.licences_read_at IS NULL THEN NULL
                             ELSE count(*) FILTER (WHERE a.last_activity_date IS NULL OR a.last_activity_date < ${idleWindowStart}) END)
                FROM directory_roster ro
                JOIN teammate t ON t.entra_oid = ro.oid
                LEFT JOIN m365_seat_activity a ON a.upn = ro.upn
               WHERE ro.assigned_sku_ids && ${seatSkus()}
                 AND EXISTS (SELECT 1 FROM usage_rollup_daily u
                              WHERE u.teammate_id = t.id AND u.tool = ${CLAUDE_CODE_TOOL}
                                AND u.day >= ${monthStart}::date AND u.day <= ${today}::date)) AS across
        FROM (SELECT 1) one
        LEFT JOIN m365_seat_read sr ON true`)),
  ]
  if (!head?.connected) {
    return {
      connected: false,
      month,
      headline: 'Microsoft 365 is not connected, so there is nothing to show here yet.',
      headlineStrong: null,
      seats: null,
      seatHistory: { since: null, days: [] },
      credits: { asOf: null, missingDays: 0, credits: null, usdPerCredit: null, usd: null },
      limits: null,
      acrossTools: null,
    }
  }

  const prices = pricesOf(head)
  const usdPerSeat = priceFor(prices, 'seat', month)?.usdPerUnit ?? null
  const usdPerCredit = priceFor(prices, 'credit', month)?.usdPerUnit ?? null
  const seats = await seatFigures(tx, usdPerSeat, head)

  const c = head.people_as_of === null ? null : head.credits
  const credits: MicrosoftCreditSplit | null = c
    ? { assigned: Number(c.assigned), tagged: Number(c.tagged), none: Number(c.none), total: Number(c.assigned) + Number(c.tagged) + Number(c.none) }
    : null
  const creditsUsd: MicrosoftCreditSplit | null =
    usdPerCredit === null || credits === null
      ? null
      : { assigned: credits.assigned * usdPerCredit, tagged: credits.tagged * usdPerCredit, none: credits.none * usdPerCredit, total: credits.total * usdPerCredit }

  const limitRows = lastDay < monthStart ? null : await limitCountFor(tx, regionLimitPeople(null, monthStart), monthStart, lastDay, clock.now)
  const limits = limitRows
    ? { asOf: limitRows.asOf, partial: limitRows.partial, atOrOver: limitRows.atOrOver, onProjectWithBudgetLeft: limitRows.onProjectWithBudgetLeft, notCountedMixed: limitRows.notCountedMixed }
    : null

  const a = head.across
  const idleAcross = a && a.idle !== null ? Number(a.idle) : null
  return {
    connected: true,
    month,
    ...microsoftHeadline({
      seats: seats?.total ?? null,
      idle: seats?.idle ?? null,
      namesHidden: head.names_hidden === true,
      reportRefreshDate: head.report_refresh_date,
      idleIsEstimate: seats?.idleIsEstimate ?? false,
      idleMonthlyUsd: seats?.idleMonthlyUsd ?? null,
      limits,
    }),
    seats,
    seatHistory: await seatHistory(tx, today),
    credits: { asOf: head.people_as_of, missingDays: daysInRange(monthStart, lastDay) - Number(head.people_days), credits, usdPerCredit, usd: creditsUsd },
    limits,
    acrossTools: a
      ? {
          seatHoldersUsingClaudeCode: Number(a.both),
          idleInCopilot: idleAcross,
          idleMonthlyUsd: usdPerSeat !== null && idleAcross !== null ? idleAcross * usdPerSeat : null,
        }
      : null,
  }
}
