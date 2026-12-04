import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { recomputeScopeNewestFirst } from '../../../../../governance/recompute'
import { persistCopilotOverageAllocation } from '../../../../../governance/copilot-overage-allocation'
import { lockGovernanceCutoverForBillingEdit } from '../../../../../governance/cutover'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { translatePgConstraintError } from '../../../../../utils/pg-constraint-error'
import {
  reconciliationModeSchema,
  billingSchema,
  overageAllocationPolicySchema,
  credentialSecretNameSchema,
  githubAppIdSchema,
  canonicaliseExternalId,
  type Provider,
} from '../../../../../reconciliation/provider-validation'
import { clientAddress } from '../../../../../utils/client-address'

const Body = z
  .object({
    externalId: z.string().min(1).max(200).optional(),
    displayName: z.string().min(1).max(200).optional(),
    reconciliationMode: reconciliationModeSchema.optional(),
    billing: billingSchema.optional(),
    credentialSecretName: credentialSecretNameSchema.nullish(),
    flatSeatPriceUsd: z.number().min(0).max(1_000_000).nullish(),
    includedAllowanceUsd: z.number().min(0).max(1_000_000).nullish(),
    overageAllocationPolicy: overageAllocationPolicySchema.optional(),
    githubAppId: githubAppIdSchema.nullish(),
    notes: z.string().max(2000).nullish(),
  })
  .refine((d) => Object.keys(d).length > 0, 'at least one field must be supplied')

function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid provider enterprise update',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid provider enterprise update',
      status: 400,
      detail,
    },
  })
}

interface CurrentRow extends Record<string, unknown> {
  provider: string
  external_id: string
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'provider-enterprise id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const has = (k: keyof typeof body) => Object.prototype.hasOwnProperty.call(body, k)

  return await withRequestRls(event, async (tx) => {
    if (has('billing')) {
      await lockGovernanceCutoverForBillingEdit(tx)
    }
    const rows = await tx.execute<CurrentRow>(sql`
      SELECT provider, external_id FROM provider_enterprise WHERE id = ${id}::uuid LIMIT 1
    `)
    const cur = [...rows][0]
    if (!cur) {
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
    const provider = cur.provider as Provider

    if (has('githubAppId') && body.githubAppId != null && provider !== 'github') {
      badRequest('github_app_id is only valid for a github enterprise')
    }

    let nextExternalId = cur.external_id
    if (has('externalId')) {
      const canon = canonicaliseExternalId(provider, body.externalId!)
      if ('error' in canon) badRequest(canon.error)
      nextExternalId = canon.value
      const dupe = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM provider_enterprise
        WHERE provider = ${provider}
          AND lower(external_id) = lower(${nextExternalId})
          AND id <> ${id}::uuid
        LIMIT 1
      `)
      if ([...dupe][0]) {
        throw createError({
          statusCode: 409,
          statusMessage: 'Provider enterprise already exists',
          data: {
            type: 'https://tokenscope.example.com/errors/conflict',
            title: 'Provider enterprise already exists',
            status: 409,
            detail: `A ${provider} enterprise with external_id '${nextExternalId}' already exists.`,
          },
        })
      }
    }

    const sets = []
    if (has('externalId')) sets.push(sql`external_id = ${nextExternalId}`)
    if (has('displayName')) sets.push(sql`display_name = ${body.displayName}`)
    if (has('reconciliationMode')) sets.push(sql`reconciliation_mode = ${body.reconciliationMode}`)
    if (has('billing')) sets.push(sql`billing = ${body.billing}`)
    if (has('credentialSecretName'))
      sets.push(sql`credential_secret_name = ${body.credentialSecretName ?? null}`)
    if (has('flatSeatPriceUsd'))
      sets.push(sql`flat_seat_price_usd = ${body.flatSeatPriceUsd != null ? body.flatSeatPriceUsd.toFixed(6) : null}::numeric`)
    if (has('includedAllowanceUsd'))
      sets.push(sql`included_allowance_usd = ${body.includedAllowanceUsd != null ? body.includedAllowanceUsd.toFixed(6) : null}::numeric`)
    if (has('overageAllocationPolicy'))
      sets.push(sql`overage_allocation_policy = ${body.overageAllocationPolicy}`)
    if (has('githubAppId')) sets.push(sql`github_app_id = ${body.githubAppId ?? null}`)
    if (has('notes')) sets.push(sql`notes = ${body.notes ?? null}`)

    try {
      await tx.execute(sql`
        UPDATE provider_enterprise SET ${sql.join(sets, sql`, `)} WHERE id = ${id}::uuid
      `)
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': {
          title: 'Provider enterprise already exists',
          detail: `A ${provider} enterprise with external_id '${nextExternalId}' already exists.`,
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'provider-enterprise-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: id,
      payload: {
        provider,
        changed: {
          ...(has('externalId') ? { external_id: nextExternalId } : {}),
          ...(has('displayName') ? { display_name: body.displayName } : {}),
          ...(has('reconciliationMode') ? { reconciliation_mode: body.reconciliationMode } : {}),
          ...(has('billing') ? { billing: body.billing } : {}),
          ...(has('credentialSecretName')
            ? { credential_secret_name: body.credentialSecretName ?? null }
            : {}),
          ...(has('flatSeatPriceUsd') ? { flat_seat_price_usd: body.flatSeatPriceUsd ?? null } : {}),
          ...(has('includedAllowanceUsd')
            ? { included_allowance_usd: body.includedAllowanceUsd ?? null }
            : {}),
          ...(has('overageAllocationPolicy')
            ? { overage_allocation_policy: body.overageAllocationPolicy }
            : {}),
          ...(has('githubAppId') ? { github_app_id: body.githubAppId ?? null } : {}),
          ...(has('notes') ? { notes: body.notes ?? null } : {}),
        },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    const governanceRecompute = has('billing')
      ? await recomputeScopeNewestFirst(tx, { providerEnterpriseId: id })
      : { complete: true }

    if (has('overageAllocationPolicy')) {
      const months = await tx.execute<{ month: string }>(sql`
        SELECT DISTINCT b.month::text AS month
        FROM copilot_pool_bill b
        WHERE b.provider_enterprise_id = ${id}::uuid
        ORDER BY month
      `)
      for (const m of months) {
        await persistCopilotOverageAllocation(tx, {
          providerEnterpriseId: id,
          enterpriseExternalId: nextExternalId,
          month: m.month,
          actorTeammateId: caller.teammateId,
          ipAddress: ip,
          userAgent: ua,
        })
      }
    }

    return { id, updated: true, governanceRecompute }
  })
})
