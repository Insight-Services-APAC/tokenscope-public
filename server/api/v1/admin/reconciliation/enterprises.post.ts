import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { providerEnterprise } from '../../../../../drizzle/schema'
import { resweepProviderEnterpriseReferences } from '../../../../workers/governance-key-backfill'
import {
  enterpriseProviderSchema,
  openaiBillingPlanSchema,
  reconciliationModeSchema,
  billingSchema,
  overageAllocationPolicySchema,
  credentialSecretNameSchema,
  githubAppIdSchema,
  canonicaliseExternalId,
  validateEnterpriseSettings,
} from '../../../../reconciliation/provider-validation'
import { seedInitialCopilotRatePlan } from '../../../../governance/copilot-rate-plan'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../../db/statement-limit'
import { recordOpenAiBillDue } from '../../../../reconciliation/openai/charging'
import { clientAddress } from '../../../../utils/client-address'
import { requestClock } from '../../../../utils/request-clock'

const Body = z.object({
  provider: enterpriseProviderSchema,
  externalId: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  reconciliationMode: reconciliationModeSchema.optional().default('indicative'),
  billing: billingSchema.optional().default('tracked'),
  credentialSecretName: credentialSecretNameSchema.nullish(),
  flatSeatPriceUsd: z.number().min(0).max(1_000_000).nullish(),
  includedAllowanceUsd: z.number().min(0).max(1_000_000).nullish(),
  overageAllocationPolicy: overageAllocationPolicySchema.optional().default('consumption-share'),
  githubAppId: githubAppIdSchema.nullish(),
  openaiBillingPlan: openaiBillingPlanSchema.optional(),
  notes: z.string().max(2000).nullish(),
})

function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid provider enterprise',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid provider enterprise',
      status: 400,
      detail,
    },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'platform-admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  const canon = canonicaliseExternalId(body.provider, body.externalId)
  if ('error' in canon) badRequest(canon.error)
  const externalId = canon.value
  const settingsError = validateEnterpriseSettings(body.provider, body)
  if (settingsError) badRequest(settingsError)
  const openaiBillingPlan = body.provider === 'openai' ? body.openaiBillingPlan ?? 'unconfirmed' : null
  const credentialSecretName = body.credentialSecretName ?? null
  const githubAppId = body.githubAppId ?? null
  if (githubAppId && body.provider !== 'github') {
    badRequest('github_app_id is only valid for a github enterprise')
  }

  return await withRequestRls(event, async (tx) => {
    const dupe = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM provider_enterprise
      WHERE provider = ${body.provider} AND lower(external_id) = lower(${externalId})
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
          detail: `A ${body.provider} enterprise with external_id '${externalId}' already exists.`,
        },
      })
    }

    let created: { id: string } | undefined
    try {
      ;[created] = await tx
        .insert(providerEnterprise)
        .values({
          provider: body.provider,
          externalId,
          displayName: body.displayName,
          reconciliationMode: body.reconciliationMode,
          billing: body.billing,
          credentialSecretName,
          flatSeatPriceUsd: body.flatSeatPriceUsd != null ? body.flatSeatPriceUsd.toFixed(6) : null,
          includedAllowanceUsd: body.includedAllowanceUsd != null ? body.includedAllowanceUsd.toFixed(6) : null,
          overageAllocationPolicy: body.overageAllocationPolicy,
          githubAppId,
          openaiBillingPlan,
          notes: body.notes ?? null,
        })
        .returning({ id: providerEnterprise.id })
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': {
          title: 'Provider enterprise already exists',
          detail: `A ${body.provider} enterprise with external_id '${externalId}' already exists.`,
        },
      })
    }

    if (openaiBillingPlan !== null) await recordOpenAiBillDue(tx, created!.id, requestClock(event).today)

    const seededRatePlan = await seedInitialCopilotRatePlan(tx, {
      providerEnterpriseId: created!.id,
      flatSeatPriceUsd: body.flatSeatPriceUsd ?? null,
      includedAllowanceUsd: body.includedAllowanceUsd ?? null,
      actorTeammateId: caller.teammateId,
      ipAddress: ip,
      userAgent: ua,
    })

    await recordAuditEvent(tx, {
      eventType: 'provider-enterprise-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-enterprise',
      subjectId: created!.id,
      payload: {
        provider: body.provider,
        external_id: externalId,
        display_name: body.displayName,
        reconciliation_mode: body.reconciliationMode,
        billing: body.billing,
        credential_secret_name: credentialSecretName,
        flat_seat_price_usd: body.flatSeatPriceUsd ?? null,
        included_allowance_usd: body.includedAllowanceUsd ?? null,
        overage_allocation_policy: body.overageAllocationPolicy,
        github_app_id: githubAppId,
        ...(openaiBillingPlan ? { openai_billing_plan: openaiBillingPlan } : {}),
        notes: body.notes ?? null,
        seeded_rate_plan_id: seededRatePlan?.id ?? null,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    return {
      id: created!.id,
      provider: body.provider,
      externalId,
      displayName: body.displayName,
      reconciliationMode: body.reconciliationMode,
      billing: body.billing,
      flatSeatPriceUsd: body.flatSeatPriceUsd ?? null,
      includedAllowanceUsd: body.includedAllowanceUsd ?? null,
      overageAllocationPolicy: body.overageAllocationPolicy,
      githubAppId,
      openaiBillingPlan,
      governanceResweep:
        body.provider === 'github'
          ? await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, () =>
              resweepProviderEnterpriseReferences(tx, { providerEnterpriseId: created!.id, externalId }),
            )
          : null,
    }
  })
})
