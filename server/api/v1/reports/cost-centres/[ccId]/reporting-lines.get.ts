import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { REPORTING_LINE_AXES } from '../../../../../../shared/reports/reporting-line'
import { requireAuth } from '../../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../../auth/report-scope'
import { withRequestRls } from '../../../../../db/request-rls'
import { withReportCache, identityKey, normalizedQuery } from '../../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../../reporting/params'
import { resolveCostCentreDrill, ccReportingLineSource } from '../../../../../reporting/cost-centres'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../../reporting/engine/people-page'
import { billedSourceSql, fetchReportingLines, lineOidSql, readReportingLineVersion } from '../../../../../reporting/engine/reporting-line-axis'
import { clampedFinance, scopeSql } from '../../../../../reporting/engine/scope'
import { copilotChargebackEnabled } from '../../../../../reports/copilot-mode'
import { parseSpendLens } from '../../../../../../shared/usage/lens'
import { sql } from 'drizzle-orm'
import { OID_PARAM } from '../../../../../reporting/reporting-line-params'
import { requestClock } from '../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { getValidated } from '../../../../../utils/validated-body'
import { MONTH_REGEX } from '../../../../../utils/period'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  axis: z.enum(REPORTING_LINE_AXES).default('manager'),
  lane: z.string().optional(),
  parent: OID_PARAM.optional(),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const session = await requireAuth(event)
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  const query = await getValidated(event, Query)
  const people = parsePeoplePage(query)
  const lens = parseSpendLens(query.lane)
  const clock = requestClock(event)
  const win = resolveReportWindow(query, { now: new Date(clock.now) })

  const { grants, cc, version } = await withRequestRls(event, async (tx) => {
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    const cc = await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    return { grants, cc, version: await readReportingLineVersion(tx) }
  })

  return await withReportCache(
    event,
    [
      'cost-centres/reporting-lines',
      `cc:${cc.id}`,
      normalizedQuery(query),
      identityKey(session),
      `grant:${grants.costCentre}`,
      clock.settledThrough,
      version,
    ],
    () =>
      withRequestRls(event, (tx) => {
        // why(security): the billed lens clamps to this one Business Unit's own charge rows, the same predicate the unit's Charged figure reads (v_finance_bill_chargeback and the pooled Copilot view, both by cost_owning_unit_id).
        const financeScope = clampedFinance(sql`u.cost_owning_unit_id = ${cc.id}::uuid`)
        return fetchReportingLines(tx, {
          axis: query.axis,
          lens,
          source: lens === 'chargeback' ? billedSourceSql(scopeSql(financeScope), win) : ccReportingLineSource(cc.id, win),
          range: win,
          now: clock.now,
          parent: query.parent ?? null,
          people,
          billing: { copilotChargeback: copilotChargebackEnabled(), financeScope },
          // why(security): only the unit's own people are named as managers (the same teammates the unit's provider-usage clamp counts).
          visiblePeople: sql`SELECT ${lineOidSql('vt')} AS oid FROM teammate vt
            JOIN v_org_unit_cost_owner vc ON vc.org_unit_id = vt.org_unit_id
            WHERE vt.entra_oid IS NOT NULL AND vc.cost_owning_unit_id = ${cc.id}::uuid`,
        })
      }, { isolationLevel: 'repeatable read' }),
  )
})
