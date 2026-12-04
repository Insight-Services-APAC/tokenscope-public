import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope } from '../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { translatePgConstraintError } from '../../../../utils/pg-constraint-error'
import { providerOrg } from '../../../../../drizzle/schema'
import { readSecret } from '../../../../reconciliation/credentials'
import { validateKeyFormat } from '../../../../anthropic/health'
import { assertOrgUnitInRegion } from '../../../../db/org-units'
import { resweepProviderOrgReferences } from '../../../../workers/governance-key-backfill'
import {
  providerSchema,
  reconciliationModeSchema,
  billingSchema,
  apiKindSchema,
  credentialSecretNameSchema,
  validateApiKindForProvider,
  validateReconciledCredential,
  canonicaliseExternalId,
} from '../../../../reconciliation/provider-validation'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../../db/statement-limit'
import { clientAddress } from '../../../../utils/client-address'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const Body = z.object({
  provider: providerSchema,
  externalOrgId: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  reconciliationMode: reconciliationModeSchema,
  billing: billingSchema.optional().default('tracked'),
  apiKind: apiKindSchema.nullish(),
  credentialSecretName: credentialSecretNameSchema.nullish(),
  providerEnterpriseId: z.string().regex(UUID_RE).nullish(),
  regionId: z.string().regex(UUID_RE).nullish(),
  costOwningUnitId: z.string().regex(UUID_RE).nullish(),
  notes: z.string().max(2000).nullish(),
})

function platformAdminOnly(detail: string): never {
  throw createError({
    statusCode: 403,
    statusMessage: 'Forbidden',
    data: {
      type: 'https://tokenscope.example.com/errors/forbidden',
      title: 'Forbidden',
      status: 403,
      detail,
    },
  })
}

function badRequest(detail: string): never {
  throw createError({
    statusCode: 400,
    statusMessage: 'Invalid provider org',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid provider org',
      status: 400,
      detail,
    },
  })
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  if (!isPlatformAdmin(caller.role)) {
    if (!body.regionId) platformAdminOnly('An unmapped provider org (no region) is estate-wide; only an Admin may write it.')
    if (body.credentialSecretName) platformAdminOnly('The credential namespace is deployment-wide; only an Admin may assign credentialSecretName.')
    if (body.provider === 'anthropic' && body.providerEnterpriseId) {
      platformAdminOnly("Linking an Anthropic org to an enterprise can hand it the enterprise's key; only an Admin may change providerEnterpriseId on an Anthropic org.")
    }
  }
  if (body.regionId) await requireRegionScope(event, body.regionId)

  const apiKind = body.apiKind ?? null
  const credentialSecretName = body.credentialSecretName ?? null
  const providerEnterpriseId = body.providerEnterpriseId ?? null
  const regionId = body.regionId ?? null
  const costOwningUnitId = body.costOwningUnitId ?? null

  const apiKindErr = validateApiKindForProvider(body.provider, apiKind)
  if (apiKindErr) badRequest(apiKindErr)
  const credErr = validateReconciledCredential(
    body.provider,
    body.reconciliationMode,
    credentialSecretName,
  )
  if (credErr) badRequest(credErr)

  const canon = canonicaliseExternalId(body.provider, body.externalOrgId)
  if ('error' in canon) badRequest(canon.error)
  const externalOrgId = canon.value

  if (body.provider === 'anthropic' && apiKind && credentialSecretName) {
    const key = readSecret('anthropic', credentialSecretName)
    if (key) {
      const fmt = validateKeyFormat(apiKind, key)
      if (!fmt.ok) {
        badRequest(
          `the wired key for '${credentialSecretName}' looks like a ${fmt.looksLike} key, which does not match api_kind '${apiKind}'`,
        )
      }
    }
  }

  return await withRequestRls(event, async (tx) => {
    if (providerEnterpriseId) {
      const entRows = await tx.execute<{ provider: string }>(sql`
        SELECT provider FROM provider_enterprise WHERE id = ${providerEnterpriseId}::uuid LIMIT 1
      `)
      const ent = [...entRows][0]
      if (!ent) {
        throw createError({
          statusCode: 404,
          statusMessage: 'Enterprise not found',
          data: {
            type: 'https://tokenscope.example.com/errors/not-found',
            title: 'Enterprise not found',
            status: 404,
            detail: 'No provider_enterprise matches providerEnterpriseId.',
          },
        })
      }
      if (ent.provider !== body.provider) {
        badRequest(
          `providerEnterpriseId references a ${ent.provider} enterprise, but the org is ${body.provider}`,
        )
      }
    }

    if (costOwningUnitId) {
      if (regionId) {
        await assertOrgUnitInRegion(tx, {
          orgUnitId: costOwningUnitId,
          regionId,
          mustBeActive: true,
          statusMessage: 'costOwningUnitId is not an active org unit in the org\'s mapped region',
          data: {
            type: 'https://tokenscope.example.com/errors/unprocessable',
            title: 'Unprocessable',
            status: 422,
            detail: 'costOwningUnitId must reference an active org unit in the org\'s mapped region.',
          },
        })
      }
      const ouRows = await tx.execute<{ is_cost_owning_unit: boolean }>(sql`
        SELECT is_cost_owning_unit FROM org_unit
        WHERE id = ${costOwningUnitId}::uuid AND retired_at IS NULL LIMIT 1
      `)
      const ou = [...ouRows][0]
      if (!ou) {
        throw createError({
          statusCode: 404,
          statusMessage: 'Org unit not found',
          data: {
            type: 'https://tokenscope.example.com/errors/not-found',
            title: 'Org unit not found',
            status: 404,
            detail: 'No active org_unit matches costOwningUnitId.',
          },
        })
      }
      if (!ou.is_cost_owning_unit) {
        badRequest('costOwningUnitId must reference a Business Unit (an org unit with is_cost_owning_unit = true)')
      }
    }

    const dupe = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM provider_org
      WHERE provider = ${body.provider} AND lower(external_org_id) = lower(${externalOrgId})
      LIMIT 1
    `)
    if ([...dupe][0]) {
      throw createError({
        statusCode: 409,
        statusMessage: 'Provider org already exists',
        data: {
          type: 'https://tokenscope.example.com/errors/conflict',
          title: 'Provider org already exists',
          status: 409,
          detail: `A ${body.provider} org with external_org_id '${externalOrgId}' already exists.`,
        },
      })
    }

    let created: { id: string } | undefined
    try {
      ;[created] = await tx
        .insert(providerOrg)
        .values({
          provider: body.provider,
          externalOrgId,
          displayName: body.displayName,
          reconciliationMode: body.reconciliationMode,
          billing: body.billing,
          apiKind,
          credentialSecretName,
          providerEnterpriseId,
          regionId,
          costOwningUnitId,
          notes: body.notes ?? null,
        })
        .returning({ id: providerOrg.id })
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23505': {
          title: 'Provider org already exists',
          detail: `A ${body.provider} org with external_org_id '${externalOrgId}' already exists.`,
        },
        '23503': {
          status: 404,
          title: 'Enterprise not found',
          detail: 'The linked enterprise was deleted while creating the org.',
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'provider-org-created',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-org',
      subjectId: created!.id,
      payload: {
        provider: body.provider,
        external_org_id: externalOrgId,
        display_name: body.displayName,
        reconciliation_mode: body.reconciliationMode,
        billing: body.billing,
        api_kind: apiKind,
        credential_secret_name: credentialSecretName,
        provider_enterprise_id: providerEnterpriseId,
        region_id: regionId,
        cost_owning_unit_id: costOwningUnitId,
        notes: body.notes ?? null,
      },
      ipAddress: ip,
      userAgent: ua,
    })

    // why(rls): the resweep must stay in this transaction; it reads the provider_org row inserted above.
    const resweep = await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, () =>
      resweepProviderOrgReferences(tx, {
        providerOrgId: created!.id,
        provider: body.provider,
        externalOrgId,
        providerEnterpriseId,
      }),
    )

    return {
      id: created!.id,
      provider: body.provider,
      externalOrgId,
      displayName: body.displayName,
      reconciliationMode: body.reconciliationMode,
      billing: body.billing,
      apiKind,
      providerEnterpriseId,
      governanceResweep: resweep,
    }
  })
})
