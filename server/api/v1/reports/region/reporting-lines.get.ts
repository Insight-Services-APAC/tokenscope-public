import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { parseSpendLens } from '../../../../../shared/usage/lens'
import { REPORTING_LINE_AXES } from '../../../../../shared/reports/reporting-line'
import { requireAuth } from '../../../../utils/auth'
import { getValidated } from '../../../../utils/validated-body'
import { withRequestRls } from '../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery, regionRequestKey } from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import { resolveRegionRequest, isValidRegionParam } from '../../../../reporting/region-scope'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../reporting/engine/people-page'
import { sql } from 'drizzle-orm'
import { requestClock } from '../../../../utils/request-clock'
import { billedSourceSql, fetchReportingLines, lineOidSql, readReportingLineVersion, usageSourceSql } from '../../../../reporting/engine/reporting-line-axis'
import {
  clampedFinance,
  clampedUsage,
  scopeSql,
  wholeCompanyFinance,
  wholeCompanyUsage,
} from '../../../../reporting/engine/scope'
import { MONTH_REGEX } from '../../../../utils/period'
import { copilotChargebackEnabled } from '../../../../reports/copilot-mode'
import { OID_PARAM } from '../../../../reporting/reporting-line-params'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().refine(isValidRegionParam, 'region must be a uuid or "all"').optional(),
  ou: z.string().uuid().optional(),
  axis: z.enum(REPORTING_LINE_AXES).default('manager'),
  lane: z.string().optional(),
  parent: OID_PARAM.optional(),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const query = await getValidated(event, Query)
  const win = resolveReportWindow(query)
  const lens = parseSpendLens(query.lane)
  const people = parsePeoplePage(query)
  const copilotChargeback = copilotChargebackEnabled()

  const { req, version } = await withRequestRls(event, async (tx) => ({
    req: await resolveRegionRequest(event, tx, { region: query.region, ou: query.ou }),
    version: await readReportingLineVersion(tx),
  }))
  const session = await requireAuth(event)

  return await withReportCache(
    event,
    ['region/reporting-lines', normalizedQuery(query), identityKey(session), regionRequestKey(req), version],
    () =>
      withRequestRls(event, async (tx) => {
        const financeScope =
          req.width === 'all-regions'
            ? wholeCompanyFinance
            : clampedFinance(req.scope.financeScope('u.region_id', 'u.cost_owning_unit_id'))
        // why(security): the usage lens clamps by the person's current placement, the billed lens by the charge's own region and Business Unit (a charge with no person has no placement); each is the report's own predicate.
        const usageClamp =
          req.width === 'all-regions'
            ? scopeSql(wholeCompanyUsage)
            : scopeSql(clampedUsage(req.scope.usageScope('u.teammate_id')))
        return await fetchReportingLines(tx, {
          axis: query.axis,
          lens,
          source: lens === 'chargeback' ? billedSourceSql(scopeSql(financeScope), win) : usageSourceSql(usageClamp, win),
          range: win,
          parent: query.parent ?? null,
          people,
          now: requestClock(event).now,
          billing: { copilotChargeback, financeScope },
          // why(security): a manager is named only when the report's own scope covers them: someone clamped to one region or their own unit never sees anyone else as a group.
          visiblePeople:
            req.width === 'all-regions'
              ? null
              : sql`SELECT ${lineOidSql('vt')} AS oid FROM teammate vt WHERE vt.entra_oid IS NOT NULL AND ${req.scope.usageScope('vt.id')}`,
        })
      }, { isolationLevel: 'repeatable read' }),
  )
})
