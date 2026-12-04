import { createError, defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { isPlatformAdmin } from '../../../../../../../shared/auth/roles'
import { requireRole } from '../../../../../../auth/rbac'
import { requireReportScope, costCentreScopeOpts } from '../../../../../../auth/report-scope'
import { requireM365Preview } from '../../../../../../m365/gate'
import { withRequestRls } from '../../../../../../db/request-rls'
import { resolveCostCentreDrill } from '../../../../../../reporting/cost-centres'
import { requestClock } from '../../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { connectedTenant } from '../../../../../../m365/tenant'
import { addDays } from '../../../../../../m365/days'
import { limitAsOf, limitRead, personLimitsSql } from '../../../../../../m365/limit-count'

const SHOWN = 25

// why(rbac): the people at a Microsoft limit are named only to admins, and only inside their own region, because nobody below admin sees another person's limit.
export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const session = await requireRole(event, 'admin')
  const ccId = requireUuidParam(event, 'ccId', 'Business Unit id')
  const clock = requestClock(event)
  const monthStart = `${clock.today.slice(0, 7)}-01`
  const lastDay = addDays(clock.today, -1)
  return await withRequestRls(event, async (tx) => {
    const { grants } = await requireReportScope(event, tx, 'cost-centre')
    const unit = await resolveCostCentreDrill(tx, session, ccId, costCentreScopeOpts(session, grants))
    // why(rbac): a finance grant makes the unit resolver unbounded, so named people are clamped to the admin's own region here; only a platform admin reads across regions.
    if (!isPlatformAdmin(session.role) && unit.regionId !== session.regionId) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: { type: 'https://tokenscope.example.com/errors/forbidden', title: 'Forbidden', status: 403, detail: 'Business Unit not in your scope' },
      })
    }
    const none = { month: clock.today.slice(0, 7), asOf: null as string | null, total: 0, rows: [] as { teammateId: string; name: string; credits: number; limit: number | null }[] }
    if ((await connectedTenant(tx)) === null || lastDay < monthStart) return none
    const read = await limitRead(tx)
    const asOf = read.readable ? await limitAsOf(tx, monthStart, lastDay) : null
    if (!asOf) return none
    const people = sql`(SELECT DISTINCT d.teammate_id FROM m365_person_day d
                         WHERE d.cost_owning_unit_id = ${ccId}::uuid AND d.day >= ${monthStart}::date AND d.day <= ${asOf}::date)`
    const rows = [
      ...(await tx.execute<{ teammate_id: string; name: string; credits: string; limit_value: string | null; total: number }>(sql`
        SELECT pl.teammate_id::text AS teammate_id, COALESCE(NULLIF(t.display_name, ''), t.email) AS name,
               pl.credits::text AS credits, pl.limit_value::text AS limit_value, (COUNT(*) OVER ())::int AS total
          FROM (${personLimitsSql(monthStart, asOf, people)}) pl
          JOIN teammate t ON t.id = pl.teammate_id
         WHERE pl.state = 'over'
         ORDER BY pl.credits DESC, pl.teammate_id
         LIMIT ${SHOWN}`)),
    ]
    return {
      month: none.month,
      asOf,
      total: rows[0]?.total ?? 0,
      rows: rows.map((r) => ({ teammateId: r.teammate_id, name: r.name, credits: Number(r.credits), limit: r.limit_value === null ? null : Number(r.limit_value) })),
    }
  })
})
