import { defineEventHandler, createError } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { requestClock } from '../../../../utils/request-clock'
import { RateCardBody, assertNoDuplicateLines } from '../../../../admin/rate-card-draft'
import { readRateCardPreview } from '../../../../admin/rate-card-preview'
import { previewMonth } from '../../../../../shared/admin/rate-card-preview'

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, RateCardBody)
  // why(invariant): Postgres returns region ids in lower case and the preview compares them as strings, so an upper-case id must not read as another region.
  const regionId = body.region_id?.toLowerCase() ?? null
  assertNoDuplicateLines(body.lines)

  if (regionId === null) {
    if (!isPlatformAdmin(caller.role)) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Forbidden',
          status: 403,
          detail: 'A global rate card requires an Admin.',
        },
      })
    }
  } else {
    await requireRegionScope(event, regionId)
  }

  const clock = requestClock(event)
  const month = previewMonth(clock.settledThrough)
  const draft = {
    regionId,
    lines: body.lines.map((l) => ({
      unit: l.unit,
      unitQty: l.unit_qty,
      unitCostUsd: Number(l.unit_cost_usd),
      model: l.model,
    })),
  }

  const result = await withRequestRls(event, (tx) =>
    readRateCardPreview(tx, { scopeKey: body.scope_key, regionId, month, draft }),
  )

  return {
    estimate: true,
    today: clock.today,
    settled_through: clock.settledThrough,
    month: result.month,
    has_usage: result.hasUsage,
    now_usd: result.nowUsd,
    new_usd: result.newUsd,
    change_usd: result.changeUsd,
    change_pct: result.changePct,
    lines: result.lines.map((l) => ({
      label: l.label,
      model: l.model,
      token_type: l.tokenType,
      now_usd: l.nowUsd,
      new_usd: l.newUsd,
      change_usd: l.changeUsd,
    })),
    other: result.other
      ? { count: result.other.count, now_usd: result.other.nowUsd, new_usd: result.other.newUsd, change_usd: result.other.changeUsd }
      : null,
    unpriced_now: result.unpricedNow,
    unpriced_new: result.unpricedNew,
    not_priced: result.notPriced,
  }
})
