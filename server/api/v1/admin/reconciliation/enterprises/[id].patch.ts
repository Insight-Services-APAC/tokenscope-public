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
  openaiBillingPlanSchema,
  canonicaliseExternalId,
  validateEnterpriseSettings,
  type Billing,
  type EnterpriseProvider,
} from '../../../../../reconciliation/provider-validation'
import { recordOpenAiBillDue, setOpenAiCharging } from '../../../../../reconciliation/openai/charging'
import type { OpenaiBillingPlan } from '../../../../../../shared/admin/openai-billing-plan'
import { clientAddress } from '../../../../../utils/client-address'
import { requestClock } from '../../../../../utils/request-clock'
import { refreshOpenAiRemainders, storedOpenAiDays } from '../../../../../usage/openai-reconciliation'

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
    openaiBillingPlan: openaiBillingPlanSchema.optional(),
    // why(invariant): the month the caller was shown for the charging switch. It is checked, never stored, and a caller may leave it out.
    chargingMonthStart: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])-01$/).optional(),
    notes: z.string().max(2000).nullish(),
  })
  .refine((d) => Object.keys(d).some((k) => k !== 'chargingMonthStart'), 'at least one field must be supplied')

function monthMoved(monthStart: string): never {
  throw createError({
    statusCode: 409,
    statusMessage: 'The charging month has changed',
    data: {
      type: 'https://tokenscope.example.com/errors/conflict',
      title: 'The charging month has changed',
      status: 409,
      detail: `The switch now acts from ${monthStart}. Nothing was saved. Send that month to confirm.`,
      chargingMonthStart: monthStart,
    },
  })
}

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
  provider: EnterpriseProvider
  external_id: string
  billing: Billing
  openai_billing_plan: OpenaiBillingPlan | null
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'provider-enterprise id')
  const body = await readValidated(event, Body)
  const clock = requestClock(event)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const has = (k: keyof typeof body) => Object.prototype.hasOwnProperty.call(body, k)

  return await withRequestRls(event, async (tx) => {
    const rows = await tx.execute<CurrentRow>(sql`
      SELECT provider, external_id, billing, openai_billing_plan FROM provider_enterprise WHERE id = ${id}::uuid LIMIT 1
    `)
    let cur = [...rows][0]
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
    const provider = cur.provider
    // why(invariant): an OpenAI edit holds the row the bill pulls lock, so a switch and a pull never read each other's half. Other providers take the governance lock first, so their row is not locked here.
    if (cur.openai_billing_plan !== null) {
      cur = [...(await tx.execute<CurrentRow>(sql`
        SELECT provider, external_id, billing, openai_billing_plan FROM provider_enterprise WHERE id = ${id}::uuid FOR UPDATE
      `))][0]!
    }
    const settingsError = validateEnterpriseSettings(provider, body, {
      billing: cur.billing,
      openaiBillingPlan: cur.openai_billing_plan,
    })
    if (settingsError) badRequest(settingsError)
    const switchesCharging = cur.openai_billing_plan !== null && body.billing !== undefined && body.billing !== cur.billing
    const monthStart = `${clock.today.slice(0, 7)}-01`
    const leavesDollarPlan = body.openaiBillingPlan !== undefined && body.openaiBillingPlan !== 'enterprise-usd'
    if (switchesCharging && !leavesDollarPlan && body.chargingMonthStart !== undefined && body.chargingMonthStart !== monthStart) monthMoved(monthStart)
    const changesGovernance = provider !== 'openai' && has('billing')
    if (changesGovernance) await lockGovernanceCutoverForBillingEdit(tx)

    if (has('githubAppId') && body.githubAppId != null && provider !== 'github') {
      badRequest('github_app_id is only valid for a github enterprise')
    }

    let nextExternalId = cur.external_id
    if (has('externalId')) {
      const canon = canonicaliseExternalId(provider, body.externalId!)
      if ('error' in canon) badRequest(canon.error)
      nextExternalId = canon.value
      if (provider === 'openai' && nextExternalId !== cur.external_id) {
        badRequest('An OpenAI workspace ID cannot change after creation')
      }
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
    if (body.openaiBillingPlan) sets.push(sql`openai_billing_plan = ${body.openaiBillingPlan}`)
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

    if (cur.openai_billing_plan !== null) await recordOpenAiBillDue(tx, id, clock.today)
    const chargingFrom = switchesCharging
      ? await setOpenAiCharging(tx, id, body.billing === 'billed', new Date(clock.now), { leavesDollars: leavesDollarPlan })
      : null

    if (provider === 'openai' && body.reconciliationMode) {
      await refreshOpenAiRemainders(tx, await storedOpenAiDays(tx, id))
    }

    await recordAuditEvent(tx, {
      eventType: 'provider-enterprise-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: id,
      payload: {
        provider,
        ...(chargingFrom ? { charging_from: chargingFrom } : {}),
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
          ...(body.openaiBillingPlan ? { openai_billing_plan: body.openaiBillingPlan } : {}),
          ...(has('notes') ? { notes: body.notes ?? null } : {}),
        },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    const governanceRecompute = changesGovernance
      ? await recomputeScopeNewestFirst(tx, { providerEnterpriseId: id })
      : { complete: true }

    if (provider !== 'openai' && has('overageAllocationPolicy')) {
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

    // why(invariant): the first day the switch acts on, on or off; there only when this save changed it.
    return { id, updated: true, governanceRecompute, ...(chargingFrom ? { chargingFrom } : {}) }
  })
})
