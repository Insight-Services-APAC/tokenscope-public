import { createError, defineEventHandler, getHeader } from 'h3'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { acceptHeldPrice, dismissHeldPrice, type RefreshDecider } from '../../../../../rate-refresh/cards'
import { rateRefreshOn } from '../../../../../rate-refresh/source'
import { clientAddress } from '../../../../../utils/client-address'
import { requestClock } from '../../../../../utils/request-clock'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../utils/validated-body'

const Body = z.object({ action: z.enum(['accept', 'dismiss']) })

export default defineEventHandler(async (event): Promise<{ rate_card_id: string | null }> => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'held change id')
  const { action } = await readValidated(event, Body)
  const clock = requestClock(event)
  const by: RefreshDecider = {
    teammateId: caller.teammateId,
    ipAddress: clientAddress(event) ?? null,
    userAgent: getHeader(event, 'user-agent') ?? null,
  }

  const done = await withRequestRls(event, async (tx) => {
    if (!rateRefreshOn()) return null
    if (action === 'accept') return await acceptHeldPrice(tx, id, by, clock)
    return (await dismissHeldPrice(tx, id, by, clock)) ? { cardId: null } : null
  })
  if (!done) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Held change out of date',
      data: {
        type: 'https://tokenscope.example.com/errors/conflict',
        title: 'Held change out of date',
        status: 409,
        detail: 'This change is no longer waiting, or the rate card has changed since. Nothing was saved.',
      },
    })
  }
  return { rate_card_id: done.cardId }
})
