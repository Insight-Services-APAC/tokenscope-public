import { defineEventHandler } from 'h3'
import { requireRole } from '../../../auth/rbac'
import { isPlatformAdmin } from '../../../../shared/auth/roles'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { seatUnits } from '../../../m365/seats'
import { livePrices, priceFor } from '../../../m365/prices'
import { connectedTenant } from '../../../m365/tenant'
import { requestClock } from '../../../utils/request-clock'
import { sql } from 'drizzle-orm'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const session = await requireRole(event, 'admin')
  const regionId = isPlatformAdmin(session.role) ? null : (session.regionId ?? '00000000-0000-4000-8000-000000000000')
  const month = requestClock(event).today.slice(0, 7)
  return await withRequestRls(event, async (tx) => {
    const [read] = [
      ...(await tx.execute<{ report_refresh_date: string | null; names_hidden: boolean; licences: boolean }>(sql`
        SELECT report_refresh_date::text AS report_refresh_date, names_hidden, licences_read_at IS NOT NULL AS licences FROM m365_seat_read`)),
    ]
    const connected = (await connectedTenant(tx)) !== null
    const price = priceFor(await livePrices(tx), 'seat', month)
    const units = connected && read?.licences ? await seatUnits(tx, regionId) : []
    return {
      reportRefreshDate: connected ? (read?.report_refresh_date ?? null) : null,
      namesHidden: connected ? (read?.names_hidden ?? false) : false,
      month,
      priced: price !== null,
      units: units.map((u) => ({
        ...u,
        monthlyUsd: price ? u.seats * price.usdPerUnit : null,
        idleMonthlyUsd: price && u.idle !== null ? u.idle * price.usdPerUnit : null,
      })),
    }
  })
})
