import { createError, defineEventHandler, setHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { requireM365Preview } from '../../../../../m365/gate'
import { withRequestRls } from '../../../../../db/request-rls'
import { requestClock } from '../../../../../utils/request-clock'
import { csvEscape } from '../../../../../utils/csv-escape'
import { connectedTenant } from '../../../../../m365/tenant'
import { addDays } from '../../../../../m365/days'
import { limitCountFor, regionLimitPeople } from '../../../../../m365/limit-count'
import { auditMicrosoftRead, microsoftAccess } from '../../../../../m365/microsoft-page'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const clock = requestClock(event)
  const monthStart = `${clock.today.slice(0, 7)}-01`
  const lastDay = addDays(clock.today, -1)
  return await withRequestRls(event, async (tx) => {
    const { session } = await microsoftAccess(event, tx)
    if ((await connectedTenant(tx)) === null || lastDay < monthStart) {
      throw createError({ statusCode: 409, statusMessage: 'Conflict', data: { detail: 'There are no Microsoft limits to count yet.' } })
    }
    const count = await limitCountFor(tx, regionLimitPeople(null, monthStart), monthStart, lastDay, clock.now)
    if (!count) throw createError({ statusCode: 409, statusMessage: 'Conflict', data: { detail: 'Microsoft limits have not been read yet.' } })
    const holders = count.holders.filter((h) => h.budgetLeft)
    const names = new Map<string, { name: string; email: string; unit: string | null }>()
    if (holders.length) {
      const rows = await tx.execute<{ id: string; name: string | null; email: string; unit: string | null }>(sql`
        SELECT t.id::text AS id, t.display_name AS name, t.email, ou.display_name AS unit
          FROM teammate t LEFT JOIN org_unit ou ON ou.id = t.org_unit_id
         WHERE t.id = ANY(${sql.param(holders.map((h) => h.teammateId))}::uuid[])`)
      for (const r of rows) names.set(r.id, { name: r.name ?? r.email, email: r.email, unit: r.unit })
    }
    await auditMicrosoftRead(event, tx, session, 'microsoft-limits-exported', { people: holders.length })
    setHeader(event, 'content-type', 'text/csv; charset=utf-8')
    setHeader(event, 'content-disposition', `attachment; filename="tokenscope-microsoft-limits-${clock.today}.csv"`)
    return (
      [
        'name,email,business_unit,credits_used_this_month,limit_credits',
        ...holders
          .map((h) => ({ h, who: names.get(h.teammateId) }))
          .sort((x, y) => (x.who?.name ?? '').localeCompare(y.who?.name ?? ''))
          .map(({ h, who }) =>
            [csvEscape(who?.name ?? ''), csvEscape(who?.email ?? ''), csvEscape(who?.unit ?? ''), String(Math.round(h.credits)), h.limit === null ? '' : String(Math.round(h.limit))].join(','),
          ),
      ].join('\n') + '\n'
    )
  })
})
