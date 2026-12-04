import { defineEventHandler, createError, getHeader } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { withRequestRls } from '../../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../../utils/validated-body'
import { isRealUtcDay } from '#shared/schemas/activity'
import {
  createCopilotRatePlan,
  CopilotRatePlanError,
} from '../../../../../../governance/copilot-rate-plan'
import { clientAddress } from '../../../../../../utils/client-address'

const Body = z.object({
  validFrom: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealUtcDay, 'not a real calendar day')),
  validTo: z
    .string()
    .datetime({ offset: true })
    .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealUtcDay, 'not a real calendar day'))
    .nullish(),
  flatSeatPriceUsd: z.number().min(0).max(1_000_000).nullish(),
  includedAllowanceUsd: z.number().min(0).max(1_000_000).nullish(),
  notes: z.string().max(2000).nullish(),
})

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const providerEnterpriseId = requireUuidParam(event, 'id', 'provider-enterprise id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return withRequestRls(event, async (tx) => {
    const ent = await tx.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM provider_enterprise WHERE id = ${providerEnterpriseId}::uuid`,
    )
    if (!ent[0]) {
      throw createError({
        statusCode: 404,
        statusMessage: 'Provider enterprise not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Provider enterprise not found',
          status: 404,
          detail: 'No provider_enterprise matches the supplied id.',
        },
      })
    }

    try {
      const result = await createCopilotRatePlan(tx, {
        providerEnterpriseId,
        validFrom: body.validFrom,
        validTo: body.validTo ?? null,
        flatSeatPriceUsd: body.flatSeatPriceUsd ?? null,
        includedAllowanceUsd: body.includedAllowanceUsd ?? null,
        notes: body.notes ?? null,
        actorTeammateId: caller.teammateId,
        ipAddress: ip,
        userAgent: ua,
      })
      return result
    } catch (err) {
      if (err instanceof CopilotRatePlanError) {
        throw createError({
          statusCode: 400,
          statusMessage: 'Invalid Copilot rate plan',
          data: {
            type: 'https://tokenscope.example.com/errors/validation',
            title: 'Invalid Copilot rate plan',
            status: 400,
            detail: err.message,
          },
        })
      }
      throw err
    }
  })
})
