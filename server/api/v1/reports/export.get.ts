import { EVERY_PERSON } from '../../../reporting/engine/people-page'
import { defineEventHandler, getValidatedQuery, getQuery, setHeader, createError, type H3Event } from 'h3'
import { z } from 'zod'
import { parseSpendLens } from '../../../../shared/usage/lens'
import { requireRole, requireAuth } from '../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../auth/report-scope'
import { withRequestRls } from '../../../db/request-rls'
import { recordAuditEvent } from '../../../db/audit'
import { failValidation } from '../../../utils/validated-body'
import { m365VisibleNow } from '../../../m365/tenant'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  resolveReportMonth,
  resolveReportWindow,
  DATE_REGEX,
} from '../../../reporting/params'
import type { RegionWidth } from '../../../../shared/reports/types'
import { isAllRegions, isValidRegionParam } from '../../../reporting/region-scope'
import {
  LEGACY_REPORT_SCOPES,
  isLegacyReportScope,
} from '../../../../shared/reports/types'
import {
  resolveRegionalScope,
  fetchRegionalDrivers,
  fetchRegionalTrend,
  fetchRegionalPractices,
  fetchRegionalKpis,
  fetchRegionalTierExposure,
  fetchRegionalDailyMetrics,
  driversToCsv,
  trendToCsv,
  practicesToCsv,
  REGIONAL_DRIVER_AXES,
  type RegionalDriverAxis,
} from '../../../reporting/regional'
import {
  fetchAcrossDrivers,
  fetchAcrossRegionCards,
  fetchAcrossKpis,
  fetchConcentration,
  fetchAcrossTierExposure,
  fetchAcrossDailyMetrics,
  acrossDriversToCsv,
  acrossRegionsToCsv,
  concentrationToCsv,
  ACROSS_DRIVER_AXES,
  type AcrossDriverAxis,
} from '../../../reporting/across-regions'
import { tierExposureToCsv, perDeveloperToCsv } from '../../../reporting/behaviour-csv'
import { buildPerDeveloperSeries } from '../../../../shared/reports/per-developer'
import { copilotChargebackEnabled } from '../../../reports/copilot-mode'
import { providerStatesForMonth } from '../../../reports/settling'
import { MONTH_REGEX, monthKeyUtc } from '../../../utils/period'
import { requestClock } from '../../../utils/request-clock'
import {
  fetchVisibleCostCentres,
  fetchCostCentreCards,
  resolveCostCentreDrill,
  fetchCostCentreBurnDrill,
  fetchCostCentreBurnDrivers,
  costCentreRosterScope,
  fetchCostCentreTierExposure,
  cardsToCsv,
  driversToCsv as ccDriversToCsv,
  overSoftCapToCsv,
  COST_CENTRE_DRILL_AXES,
} from '../../../reporting/cost-centres'
import { fetchOverSoftCap } from '../../../reporting/engine/over-soft-cap'
import {
  fetchFinanceCous,
  fetchFinanceBillCheck,
  financeLedgerToCsv,
  fetchUnitFinanceCodes,
  lastCompleteMonth,
} from '../../../reporting/finance'
import { fetchFinanceChangedSinceRecorded, changedSinceRecordedCsv } from '../../../reporting/finance-recorded'
import { fetchCostOfPursuitForYear, costOfPursuitToCsv } from '../../../reporting/cost-of-pursuit'
import { fyStartMonth } from '../../../db/financial-year'
import { resolveFinancialCalendar } from '../../../../shared/reports/financial-year'

const Query = z.object({
  scope: z.literal('region'),
  report: z.string().default('drivers'),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().refine(isValidRegionParam, 'region must be a uuid or "all"').optional(),
  ou: z.string().uuid().optional(),
  axis: z.string().optional(),
  lane: z.string().optional(),
  format: z.enum(['csv']).default('csv'),
})
type ExportQuery = z.infer<typeof Query>

function normaliseExportScope(raw: Record<string, unknown>): Record<string, unknown> {
  const scope = typeof raw.scope === 'string' ? raw.scope : undefined
  if (!scope || !isLegacyReportScope(scope)) return raw
  const mapped = LEGACY_REPORT_SCOPES[scope]
  return {
    ...raw,
    scope: mapped.scope,
    ...(mapped.region === null ? {} : { region: mapped.region }),
  }
}

const CcQuery = z.object({
  scope: z.literal('cost-centre'),
  report: z.enum(['cards', 'drivers', 'over-soft-cap', 'exposure']).default('cards'),
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  cc: z.string().uuid().optional(),
  axis: z.enum(COST_CENTRE_DRILL_AXES).default('project'),
  format: z.enum(['csv']).default('csv'),
})

const FinanceQuery = z.object({
  scope: z.literal('finance'),
  report: z.enum(['ledger', 'changed', 'cost-of-pursuit']).default('ledger'),
  month: z.string().regex(MONTH_REGEX).optional(),
  region: z.string().uuid().optional(),
  format: z.enum(['csv']).default('csv'),
})

interface TeammateExportCtx {
  actorTeammateId: string
  scope: 'region' | 'cost-centre'
  width: RegionWidth | null
  costCentreId: string | null
  report: 'drivers' | 'over-soft-cap'
}

async function recordTeammateExportAudit(
  tx: PostgresJsDatabase<Record<string, unknown>>,
  ctx: TeammateExportCtx,
  stats: { rowCount: number },
): Promise<void> {
  await recordAuditEvent(tx, {
    eventType: 'report-export-teammate-axis',
    actorTeammateId: ctx.actorTeammateId,
    actorSystem: 'reports-export',
    subjectKind: ctx.costCentreId ? 'cost-centre' : 'report-scope',
    subjectId: ctx.costCentreId,
    payload: {
      scope: ctx.scope,
      width: ctx.width,
      costCentreId: ctx.costCentreId,
      report: ctx.report,
      axis: 'teammate',
      rowCount: stats.rowCount,
    },
  })
}

function respondCsv(event: H3Event, csv: string | null, filename: string): string {
  if (!csv) throw createError({ statusCode: 400, statusMessage: 'unsupported report' })
  setHeader(event, 'content-type', 'text/csv; charset=utf-8')
  setHeader(event, 'content-disposition', `attachment; filename="${filename}"`)
  return csv
}

export default defineEventHandler(async (event) => {
  // why(security): sign-in before any parsing, so an anonymous caller gets 401 for every query, never a validation answer or a 500.
  await requireAuth(event)
  const raw = normaliseExportScope(getQuery(event) as Record<string, unknown>)
  if (raw.scope === 'cost-centre') {
    return await costCentreExport(event)
  }
  if (raw.scope === 'finance') {
    return await financeExport(event)
  }

  const parsed = Query.safeParse(raw)
  if (!parsed.success) failValidation(parsed.error)
  const query = parsed.data
  return isAllRegions(query.region)
    ? await exportAllRegions(event, query)
    : await exportOneRegion(event, query)
})

async function exportOneRegion(event: H3Event, query: ExportQuery): Promise<string> {
  const clock = requestClock(event)
  const caller = await requireRole(
    event,
    'developer',
    'manager',
    'admin',
    'platform-admin',
  )
  const win = resolveReportWindow(query, { now: new Date(clock.now) })
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const axis: RegionalDriverAxis = (REGIONAL_DRIVER_AXES as readonly string[]).includes(
    query.axis ?? '',
  )
    ? (query.axis as RegionalDriverAxis)
    : 'project'
  const lens = parseSpendLens(query.lane)

  const { csv, filename } = await withRequestRls(event, async (tx) => {
    const { grants } = await requireReportScope(event, tx, 'region', { width: 'region' })
    const scope = await resolveRegionalScope(
      tx,
      caller,
      { region: query.region, ou: query.ou },
      { crossRegion: grants.regional === 'all-regions' },
    )
    const scopeLabel = scope.scopeLabel ?? 'no resolved scope'
    const kpis = await fetchRegionalKpis(tx, scope, win, {
      copilotChargeback: copilotChargebackEnabled(),
    })
    const asOfDate = kpis.asOfDate
    const slug = (scope.region?.code ?? 'region').replace(/[^a-z0-9-]/gi, '')

    if (query.report === 'trend') {
      const { series } = await fetchRegionalTrend(tx, scope, win)
      return {
        csv: trendToCsv(series, { month, asOfDate, scopeLabel }),
        filename: `tokenscope-regional-trend-${slug}-${month}.csv`,
      }
    }
    if (query.report === 'practices') {
      const rows = await fetchRegionalPractices(tx, scope, win)
      return {
        csv: practicesToCsv(rows, { month, asOfDate, scopeLabel }),
        filename: `tokenscope-regional-practices-${slug}-${month}.csv`,
      }
    }
    if (query.report === 'exposure') {
      const exposure = await fetchRegionalTierExposure(tx, scope, win)
      return {
        csv: tierExposureToCsv(exposure, { scopeLabel, asOfDate }),
        filename: `tokenscope-regional-exposure-${slug}-${month}.csv`,
      }
    }
    if (query.report === 'per-developer') {
      const daily = await fetchRegionalDailyMetrics(tx, scope, win, clock)
      return {
        csv: perDeveloperToCsv(
          buildPerDeveloperSeries(daily, { from: win.from, to: win.to }),
          { scopeLabel, asOfDate },
        ),
        filename: `tokenscope-regional-per-developer-${slug}-${month}.csv`,
      }
    }
    const drivers = await fetchRegionalDrivers(tx, scope, win, axis, lens, {
      copilotChargeback: copilotChargebackEnabled(),
      people: EVERY_PERSON,
    })
    const { rows, lane, chargebackCoverage, billedLane } = drivers
    if (axis === 'teammate') {
      await recordTeammateExportAudit(tx, {
        actorTeammateId: caller.teammateId,
        scope: 'region',
        width: 'region',
        costCentreId: null,
        report: 'drivers',
      }, { rowCount: rows.length })
    }
    return {
      csv: driversToCsv(rows, {
        month,
        asOfDate,
        axis,
        scopeLabel,
        lane,
        billedLane,
        chargebackCoverage,
      }),
      filename: `tokenscope-regional-drivers-${axis}-${slug}-${month}.csv`,
    }
  })

  return respondCsv(event, csv, filename)
}

async function exportAllRegions(event: H3Event, query: ExportQuery): Promise<string> {
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const axis: AcrossDriverAxis = (ACROSS_DRIVER_AXES as readonly string[]).includes(query.axis ?? '')
    ? (query.axis as AcrossDriverAxis)
    : 'project'
  const lens = parseSpendLens(query.lane)

  const { csv, filename } = await withRequestRls(event, async (tx) => {
    const { session } = await requireReportScope(event, tx, 'region', { width: 'all-regions' })
    const kpis = await fetchAcrossKpis(tx, win, {
      copilotChargeback: copilotChargebackEnabled(),
    })
    const asOfDate = kpis.asOfDate

    if (query.report === 'regions') {
      const cards = await fetchAcrossRegionCards(tx, win, {
        copilotChargeback: copilotChargebackEnabled(),
      })
      return {
        csv: acrossRegionsToCsv(cards, { month, asOfDate }),
        filename: `tokenscope-across-regions-regions-${month}.csv`,
      }
    }
    if (query.report === 'concentration') {
      const stats = await fetchConcentration(tx, win)
      return {
        csv: concentrationToCsv(stats, { month, asOfDate }),
        filename: `tokenscope-across-regions-concentration-${month}.csv`,
      }
    }
    if (query.report === 'exposure') {
      const exposure = await fetchAcrossTierExposure(tx, win)
      return {
        csv: tierExposureToCsv(exposure, { scopeLabel: 'the whole company', asOfDate }),
        filename: `tokenscope-across-regions-exposure-${month}.csv`,
      }
    }
    if (query.report === 'per-developer') {
      const daily = await fetchAcrossDailyMetrics(tx, win, clock)
      return {
        csv: perDeveloperToCsv(
          buildPerDeveloperSeries(daily, { from: win.from, to: win.to }),
          { scopeLabel: 'the whole company', asOfDate },
        ),
        filename: `tokenscope-across-regions-per-developer-${month}.csv`,
      }
    }
    const drivers = await fetchAcrossDrivers(tx, win, axis, lens, {
      copilotChargeback: copilotChargebackEnabled(),
      people: EVERY_PERSON,
    })
    const { lane, chargebackCoverage, rows, billedLane } = drivers
    if (axis === 'teammate') {
      await recordTeammateExportAudit(tx, {
        actorTeammateId: session.teammateId,
        scope: 'region',
        width: 'all-regions',
        costCentreId: null,
        report: 'drivers',
      }, { rowCount: rows.length })
    }
    return {
      csv: acrossDriversToCsv(rows, {
        month,
        asOfDate,
        axis,
        lane,
        billedLane,
        chargebackCoverage,
      }),
      filename: `tokenscope-across-regions-drivers-${axis}-${month}.csv`,
    }
  })

  return respondCsv(event, csv, filename)
}

async function costCentreExport(event: H3Event): Promise<string> {
  const session = await requireAuth(event)
  const query = await getValidatedQuery(event, (d) => CcQuery.parse(d))
  const now = new Date(requestClock(event).now)
  const win = resolveReportWindow(query, { now })
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const monthCtx = win.isMonth && win.monthStr ? { month: win.monthStr, now } : null

  const { csv, filename } = await withRequestRls(event, async (tx) => {
    // why(rbac): without this deny arm a caller with no cost-centre grant gets an empty 200 from the owner/subtree predicate instead of a 403.
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    const ccOpts = costCentreScopeOpts(session, grants)

    if (query.report === 'cards') {
      const ccs = await fetchVisibleCostCentres(tx, ccOpts)
      const { cards, asOfDate } = await fetchCostCentreCards(tx, ccs, win, monthCtx, {
        copilotChargeback: copilotChargebackEnabled(),
        m365: await m365VisibleNow(tx),
      })
      return {
        csv: cardsToCsv(cards, { month, asOfDate }),
        filename: `tokenscope-business-units-${month}.csv`,
      }
    }

    if (!query.cc) throw createError({ statusCode: 400, statusMessage: 'cc required for this report' })
    // why(security): the drill reports resolve and authorise the cost centre first (anti-IDOR).
    const cc = await resolveCostCentreDrill(tx, session, query.cc, ccOpts)
    const slug = cc.code.replace(/[^a-z0-9-]/gi, '')

    if (query.report === 'over-soft-cap') {
      const data = await fetchOverSoftCap(tx, await costCentreRosterScope(tx, cc.id), win, EVERY_PERSON)
      await recordTeammateExportAudit(
        tx,
        {
          actorTeammateId: session.teammateId,
          scope: 'cost-centre',
          width: null,
          costCentreId: cc.id,
          report: 'over-soft-cap',
        },
        { rowCount: data.over.length },
      )
      return {
        csv: overSoftCapToCsv(data, { month, ccLabel: cc.displayName }),
        filename: `tokenscope-business-unit-over-base-allowance-${slug}-${month}.csv`,
      }
    }

    if (query.report === 'exposure') {
      const exposure = await fetchCostCentreTierExposure(tx, cc.id, win)
      return {
        csv: tierExposureToCsv(exposure, { scopeLabel: cc.displayName, asOfDate: null }),
        filename: `tokenscope-business-unit-exposure-${slug}-${month}.csv`,
      }
    }

    const burn = await fetchCostCentreBurnDrill(tx, cc.id, win)
    const drivers = await fetchCostCentreBurnDrivers(tx, cc.id, win, query.axis, burn.burnUsd, EVERY_PERSON)
    const rows = drivers.rows
    if (query.axis === 'teammate') {
      await recordTeammateExportAudit(tx, {
        actorTeammateId: session.teammateId,
        scope: 'cost-centre',
        width: null,
        costCentreId: cc.id,
        report: 'drivers',
      }, { rowCount: rows.length })
    }
    return {
      csv: ccDriversToCsv(rows, {
        month,
        asOfDate: burn.asOf,
        axis: query.axis,
        ccLabel: cc.displayName,
      }),
      filename: `tokenscope-business-unit-drivers-${query.axis}-${slug}-${month}.csv`,
    }
  }, { isolationLevel: 'repeatable read' })

  return respondCsv(event, csv, filename)
}

async function costOfPursuitExport(event: H3Event, region: string | null): Promise<string> {
  const clock = requestClock(event)
  const csv = await withRequestRls(event, async (tx) => {
    await requireReportScope(event, tx, 'finance')
    const fy = resolveFinancialCalendar(clock.today, await fyStartMonth(tx))
    const table = await fetchCostOfPursuitForYear(tx, fy, clock.settledThrough, region)
    return costOfPursuitToCsv(table)
  })
  return respondCsv(event, csv, `tokenscope-finance-cost-of-pursuit-${clock.today.slice(0, 4)}.csv`)
}

async function financeExport(event: H3Event): Promise<string> {
  const query = await getValidatedQuery(event, (d) => FinanceQuery.parse(d))
  if (query.report === 'cost-of-pursuit') return await costOfPursuitExport(event, query.region ?? null)
  const clock = requestClock(event)
  const now = new Date(clock.now)
  const { month, range } = resolveReportMonth(query.month ?? lastCompleteMonth(now), { now })
  const copilotChargeback = copilotChargebackEnabled()
  const region = query.region ?? null

  const csv = await withRequestRls(event, async (tx) => {
    await requireReportScope(event, tx, 'finance')
    const cous = await fetchFinanceCous(tx, range, { copilotChargeback, region })
    // why(invariant): the ledger is the file finance imports, so it stays one table; the movement since the month was recorded is its own download.
    if (query.report === 'changed') {
      const changed = await fetchFinanceChangedSinceRecorded(tx, month, cous, { copilotChargeback, region })
      return changedSinceRecordedCsv(changed, month)
    }
    const check = await fetchFinanceBillCheck(tx, range, { today: clock.today })
    const states = providerStatesForMonth(month, now)
    const anthropicState = states.find((s) => s.vendor === 'anthropic')?.state ?? 'estimated'
    const githubState = states.find((s) => s.vendor === 'github')?.state ?? 'estimated'
    const financeCodes = await fetchUnitFinanceCodes(tx, cous.map((c) => c.couId))
    return financeLedgerToCsv(cous, { month, asOfDate: null, anthropicState, githubState, check, financeCodes })
  })

  const name = query.report === 'changed' ? 'changed-since-recorded' : 'ledger'
  return respondCsv(event, csv, `tokenscope-finance-${name}-${month}.csv`)
}
