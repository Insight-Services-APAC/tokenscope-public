import { defineEventHandler, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { recordAuditEvent } from '../../../../../../db/audit'
import { clientAddress } from '../../../../../../utils/client-address'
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

// why(rbac): the people at a Microsoft limit are named here to admins only, of any region, because nobody below admin sees another person's limit; each opening is recorded in the transaction that reads the names, with how many it gave.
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
    const answer = async (asOf: string | null, total: number, rows: { teammateId: string; name: string; credits: number; limit: number | null }[]) => {
      await recordAuditEvent(tx, {
        eventType: 'microsoft-limit-people-opened',
        actorTeammateId: session.teammateId,
        subjectKind: 'org_unit',
        subjectId: ccId,
        payload: { unitName: unit.displayName, people: rows.length },
        ipAddress: clientAddress(event) ?? null,
        userAgent: getHeader(event, 'user-agent') ?? null,
      })
      return { month: clock.today.slice(0, 7), asOf, total, rows }
    }
    if ((await connectedTenant(tx)) === null || lastDay < monthStart) return await answer(null, 0, [])
    const read = await limitRead(tx)
    const asOf = read.readable ? await limitAsOf(tx, monthStart, lastDay) : null
    if (!asOf) return await answer(null, 0, [])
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
    return await answer(
      asOf,
      rows[0]?.total ?? 0,
      rows.map((r) => ({ teammateId: r.teammate_id, name: r.name, credits: Number(r.credits), limit: r.limit_value === null ? null : Number(r.limit_value) })),
    )
  })
})
