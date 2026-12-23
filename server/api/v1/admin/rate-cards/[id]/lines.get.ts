import { defineEventHandler, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { requestClock } from '../../../../../utils/request-clock'
import { readCardRefresh, refreshableCard } from '../../../../../rate-refresh/view'
import type { RateCardLine, RateCardLinesResponse } from '../../../../../../shared/admin/rate-card-line-table'

interface Row extends Record<string, unknown> {
  unit: string | null
  unit_qty: string | null
  unit_cost_usd: string | null
  model: string | null
  hand_set_at: string | null
  scope_key: string
  org_wide: boolean
  refreshable: boolean
}

export default defineEventHandler(async (event): Promise<RateCardLinesResponse> => {
  const caller = await requireRole(event, 'admin')
  const id = requireUuidParam(event, 'id', 'rate-card id')
  // why(rls): RLS is inert on the owner connection; this region clamp, the list's own, is the live gate.
  const regionUnbounded = isPlatformAdmin(caller.role)
  const clock = requestClock(event)

  const { rows, refresh } = await withRequestRls(event, async (tx) => {
    const data = await tx.execute<Row>(sql`
      SELECT rl.unit,
             trim_scale(rl.unit_qty)::text AS unit_qty,
             rl.unit_cost_usd::text AS unit_cost_usd,
             rl.model,
             to_char(rl.hand_set_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS hand_set_at,
             rc.scope_key,
             (rc.region_id IS NULL AND rc.cou_id IS NULL) AS org_wide,
             ${refreshableCard(clock.now)} AS refreshable
        FROM rate_card rc
        LEFT JOIN rate_line rl ON rl.rate_card_id = rc.id
       WHERE rc.id = ${id}::uuid
         AND (${regionUnbounded} OR rc.region_id IS NULL OR rc.region_id = ${caller.regionId}::uuid)
       ORDER BY rl.model NULLS LAST, rl.unit
    `)
    const rows = [...data]
    const card = rows[0]
    // why(rbac): what the refresh did is Admin only, so a region admin's answer carries none of it.
    if (!regionUnbounded || !card?.org_wide) return { rows, refresh: undefined }
    const handSetModels = new Set(rows.flatMap((r) => (r.hand_set_at && r.model ? [r.model] : [])))
    return { rows, refresh: await readCardRefresh(tx, { scope: card.scope_key, refreshable: card.refreshable, handSetModels }, clock) }
  })

  // why(security): a card outside the caller's region answers as not found, so a region admin cannot probe ids.
  if (rows.length === 0) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Rate card not found',
      data: {
        type: 'https://tokenscope.example.com/errors/not-found',
        title: 'Rate card not found',
        status: 404,
        detail: 'No rate card matches the supplied id.',
      },
    })
  }

  const lines: RateCardLine[] = []
  for (const r of rows) {
    if (r.unit === null || r.unit_qty === null || r.unit_cost_usd === null) continue
    const line = { unit: r.unit, unit_qty: r.unit_qty, unit_cost_usd: r.unit_cost_usd, model: r.model }
    lines.push(refresh ? { ...line, hand_set_at: r.hand_set_at } : line)
  }
  return refresh ? { rate_card_id: id, lines, refresh } : { rate_card_id: id, lines }
})
