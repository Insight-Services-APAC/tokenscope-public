import { createError, type H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireAuth } from '../auth/rbac'
import { resolveReportAccess } from '../auth/report-scope'
import { isAdminRole, isPlatformAdmin } from '../../shared/auth/roles'
import type { Session } from '../utils/auth'
import type { MicrosoftCreditSplit, MicrosoftPageBody } from '../../shared/reports/microsoft-page'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { CLAUDE_CODE_TOOL } from '../../shared/usage/surface'
import { rollupLive } from '../usage/m365-lane'
import { livePrices, priceFor } from './prices'
import { idleWindowStart, IDLE_WINDOW_DAYS, seatSkus, seatUnits } from './seats'
import { addDays } from './days'
import { limitCountFor, regionLimitPeople } from './limit-count'

type Db = PostgresJsDatabase<Record<string, unknown>>

const NO_REGION = '00000000-0000-4000-8000-000000000000'

export interface MicrosoftAccess {
  session: Session
  regionId: string | null
  wide: boolean
  canDownload: boolean
}

export async function resolveMicrosoftAccess(event: H3Event, tx: Db): Promise<MicrosoftAccess | null> {
  const session = await requireAuth(event)
  const admin = isAdminRole(session.role)
  const { grants } = await resolveReportAccess(event, tx, session)
  if (!admin && !grants.finance) return null
  const platform = isPlatformAdmin(session.role)
  const wide = platform || grants.finance
  // why(rbac): a region admin with a finance grant reads company figures but downloads names only inside their own region, so the page offers them no download.
  return { session, regionId: wide ? null : (session.regionId ?? NO_REGION), wide, canDownload: admin && (platform || !grants.finance) }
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
      detail: 'The Microsoft page is for admins and for people with a finance report grant.',
    },
  })
}

export function requireDownload(access: MicrosoftAccess): void {
  if (access.canDownload) return
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail: 'Lists of people are for admins.',
    },
  })
}

const usd0 = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`
const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

export interface HeadlineFigures {
  scopeName: string
  seats: number | null
  idle: number | null
  idleIsEstimate: boolean
  idleMonthlyUsd: number | null
  limits: { atOrOver: number; onProjectWithBudgetLeft: number } | null
}

export function microsoftHeadline(f: HeadlineFigures): string {
  const parts: string[] = []
  if (f.seats === null) parts.push('Copilot seats have not been read yet.')
  else if (f.idle === null) parts.push(`${f.scopeName} has ${plural(f.seats, 'Copilot seat', 'Copilot seats')}; Microsoft hides names here, so idle seats cannot be counted for this scope.`)
  else {
    const cost = f.idleMonthlyUsd === null ? '' : `: ${usd0(f.idleMonthlyUsd)} a month`
    const est = f.idleIsEstimate ? ' (an estimate: Microsoft hides names in its usage report)' : ''
    parts.push(`${f.scopeName} pays for ${plural(f.idle, 'Copilot seat', 'Copilot seats')} nobody used in ${IDLE_WINDOW_DAYS} days${cost}${est}.`)
  }
  if (f.limits) {
    const { atOrOver: k, onProjectWithBudgetLeft: j } = f.limits
    if (k === 0) parts.push("Nobody is at their Microsoft limit by TokenScope's count.")
    else parts.push(`${plural(k, 'person is', 'people are')} at their Microsoft limit by TokenScope's count, and ${j} of them ${j === 1 ? 'is' : 'are'} on projects with budget left.`)
  }
  return parts.join(' ')
}

interface HeadRow extends Record<string, unknown> {
  connected: boolean
  region_name: string | null
  report_refresh_date: string | null
  names_hidden: boolean | null
  active_28d: number | null
  licences: boolean | null
  credits: { assigned: string | number; tagged: string | number; none: string | number } | null
  across: { both: string | number; idle: string | number | null } | null
}

export async function microsoftPage(tx: Db, access: MicrosoftAccess, clock: { today: string; now: string }): Promise<MicrosoftPageBody> {
  const { today } = clock
  const month = today.slice(0, 7)
  const monthStart = `${month}-01`
  const lastDay = addDays(today, -1)
  const { regionId } = access
  const byTeammate = regionId === null ? sql`true` : sql`t.region_id = ${regionId}::uuid`
  const byRollup = regionId === null ? sql`true` : sql`r.region_id = ${regionId}::uuid`
  // why(perf): one statement carries every scalar this page needs; the scalars are separate subqueries so each keeps its own index path.
  const [head] = [
    ...(await tx.execute<HeadRow>(sql`
      SELECT EXISTS (SELECT 1 FROM m365_tenant WHERE disconnected_at IS NULL) AS connected,
             ${regionId === null ? sql`NULL::text` : sql`(SELECT display_name FROM region WHERE id = ${regionId}::uuid)`} AS region_name,
             sr.report_refresh_date::text AS report_refresh_date, sr.names_hidden, sr.active_28d,
             sr.licences_read_at IS NOT NULL AS licences,
             (SELECT jsonb_build_object(
                'assigned', COALESCE(SUM(r.credits) FILTER (WHERE r.basis = 'assigned'), 0),
                'tagged', COALESCE(SUM(r.credits) FILTER (WHERE r.basis IN ('own-tag', 'own-default') OR (r.basis = 'before-basis' AND r.project_id IS NOT NULL)), 0),
                'none', COALESCE(SUM(r.credits) FILTER (WHERE r.basis = 'none' OR (r.basis = 'before-basis' AND r.project_id IS NULL)), 0))
                FROM ${rollupLive} r
               WHERE r.tool = ${M365_COPILOT_TOOL} AND r.day >= ${monthStart}::date AND r.day <= ${today}::date AND ${byRollup}) AS credits,
             (SELECT jsonb_build_object('both', count(*),
                'idle', CASE WHEN sr.names_hidden OR sr.licences_read_at IS NULL THEN NULL
                             ELSE count(*) FILTER (WHERE a.last_activity_date IS NULL OR a.last_activity_date < ${idleWindowStart}) END)
                FROM directory_roster ro
                JOIN teammate t ON t.entra_oid = ro.oid
                LEFT JOIN m365_seat_activity a ON a.upn = ro.upn
               WHERE ro.assigned_sku_ids && ${seatSkus()} AND ${byTeammate}
                 AND EXISTS (SELECT 1 FROM usage_rollup_daily u
                              WHERE u.teammate_id = t.id AND u.tool = ${CLAUDE_CODE_TOOL}
                                AND u.day >= ${monthStart}::date AND u.day <= ${today}::date)) AS across
        FROM (SELECT 1) one
        LEFT JOIN m365_seat_read sr ON true`)),
  ]
  const scopeName = regionId === null ? 'The company' : (head?.region_name ?? 'Your region')
  const scope = { kind: regionId === null ? ('company' as const) : ('region' as const), name: scopeName }
  const empty: MicrosoftCreditSplit = { assigned: 0, tagged: 0, none: 0, total: 0 }
  if (!head?.connected) {
    return {
      connected: false,
      month,
      scope,
      canDownload: access.canDownload,
      headline: 'Microsoft 365 is not connected, so there is nothing to show here yet.',
      seats: null,
      credits: { credits: empty, creditPriced: false, usd: null },
      limits: null,
      acrossTools: null,
    }
  }

  const prices = await livePrices(tx)
  const seatPrice = priceFor(prices, 'seat', month)
  const creditPrice = priceFor(prices, 'credit', month)
  const licences = head.licences === true
  const namesHidden = head.names_hidden === true
  const units = licences ? await seatUnits(tx, regionId) : []
  const seatTotal = licences ? units.reduce((a, u) => a + u.seats, 0) : null
  let idle: number | null = null
  if (licences) {
    if (namesHidden) idle = regionId === null ? Math.max(0, (seatTotal ?? 0) - Number(head.active_28d ?? 0)) : null
    else idle = units.some((u) => u.idle === null) ? null : units.reduce((a, u) => a + (u.idle ?? 0), 0)
  }
  const idleIsEstimate = namesHidden && idle !== null
  const idleMonthlyUsd = seatPrice && idle !== null ? idle * seatPrice.usdPerUnit : null

  const c = head.credits
  const credits: MicrosoftCreditSplit = c
    ? { assigned: Number(c.assigned), tagged: Number(c.tagged), none: Number(c.none), total: Number(c.assigned) + Number(c.tagged) + Number(c.none) }
    : empty
  const price = creditPrice?.usdPerUnit ?? null
  const creditsUsd: MicrosoftCreditSplit | null =
    price === null
      ? null
      : { assigned: credits.assigned * price, tagged: credits.tagged * price, none: credits.none * price, total: credits.total * price }

  const limitRows = lastDay < monthStart ? null : await limitCountFor(tx, regionLimitPeople(regionId, monthStart), monthStart, lastDay, clock.now)
  const limits = limitRows
    ? { asOf: limitRows.asOf, partial: limitRows.partial, atOrOver: limitRows.atOrOver, onProjectWithBudgetLeft: limitRows.onProjectWithBudgetLeft, notCountedMixed: limitRows.notCountedMixed }
    : null

  const a = head.across
  const idleAcross = a && a.idle !== null ? Number(a.idle) : null
  return {
    connected: true,
    month,
    scope,
    canDownload: access.canDownload,
    headline: microsoftHeadline({ scopeName, seats: seatTotal, idle, idleIsEstimate, idleMonthlyUsd, limits }),
    seats: licences
      ? {
          total: seatTotal,
          idle,
          idleIsEstimate,
          namesHidden,
          seatPriced: seatPrice !== null,
          idleMonthlyUsd,
          reportRefreshDate: head.report_refresh_date,
          units: units.map((u) => ({
            orgUnitId: u.orgUnitId,
            unitName: u.unitName,
            seats: u.seats,
            idle: u.idle,
            idleMonthlyUsd: seatPrice && u.idle !== null ? u.idle * seatPrice.usdPerUnit : null,
          })),
        }
      : null,
    credits: { credits, creditPriced: price !== null, usd: creditsUsd },
    limits,
    acrossTools: a
      ? {
          seatHoldersUsingClaudeCode: Number(a.both),
          idleInCopilot: idleAcross,
          idleMonthlyUsd: seatPrice && idleAcross !== null ? idleAcross * seatPrice.usdPerUnit : null,
        }
      : null,
  }
}
