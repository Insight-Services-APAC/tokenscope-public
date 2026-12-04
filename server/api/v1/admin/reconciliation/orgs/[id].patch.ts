import { defineEventHandler, createError, getHeader } from 'h3'
import { readValidated } from '../../../../../utils/validated-body'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole, requireRegionScope, requireRegionScopeOrNotFound } from '../../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../../shared/auth/roles'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { translatePgConstraintError } from '../../../../../utils/pg-constraint-error'
import { readSecret } from '../../../../../reconciliation/credentials'
import { validateKeyFormat } from '../../../../../anthropic/health'
import { assertOrgUnitInRegion } from '../../../../../db/org-units'
import { lockGovernanceCutoverForBillingEdit } from '../../../../../governance/cutover'
import { recomputeScopeNewestFirst } from '../../../../../governance/recompute'
import { resweepProviderOrgReferences } from '../../../../../workers/governance-key-backfill'
import {
  reconciliationModeSchema,
  billingSchema,
  apiKindSchema,
  credentialSecretNameSchema,
  validateApiKindForProvider,
  validateReconciledCredential,
  type Provider,
  type ReconciliationMode,
} from '../../../../../reconciliation/provider-validation'
import type { AnthropicApiKind } from '../../../../../reconciliation/adapters/registry'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../../../db/statement-limit'
import { clientAddress } from '../../../../../utils/client-address'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const Body = z
  .object({
    displayName: z.string().min(1).max(200).optional(),
    reconciliationMode: reconciliationModeSchema.optional(),
    billing: billingSchema.optional(),
    apiKind: apiKindSchema.nullish(),
    credentialSecretName: credentialSecretNameSchema.nullish(),
    providerEnterpriseId: z.string().regex(UUID_RE).nullish(),
    regionId: z.string().regex(UUID_RE).nullish(),
    costOwningUnitId: z.string().regex(UUID_RE).nullish(),
    notes: z.string().max(2000).nullish(),
  })
  .refine((d) => Object.keys(d).length > 0, 'at least one field must be supplied')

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
    statusMessage: 'Invalid provider org update',
    data: {
      type: 'https://tokenscope.example.com/errors/validation',
      title: 'Invalid provider org update',
      status: 400,
      detail,
    },
  })
}

interface CurrentRow extends Record<string, unknown> {
  provider: string
  external_org_id: string
  reconciliation_mode: string
  api_kind: string | null
  credential_secret_name: string | null
  region_id: string | null
  cost_owning_unit_id: string | null
  provider_enterprise_id: string | null
}

export default defineEventHandler(async (event) => {
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'provider-org id')
  const body = await readValidated(event, Body)
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  if (body.regionId) await requireRegionScope(event, body.regionId)

  const has = (k: keyof typeof body) => Object.prototype.hasOwnProperty.call(body, k)

  return await withRequestRls(event, async (tx) => {
    const cutoverStatus = has('billing')
      ? await lockGovernanceCutoverForBillingEdit(tx)
      : null
    const rows = await tx.execute<CurrentRow>(sql`
      SELECT provider, external_org_id, reconciliation_mode, api_kind, credential_secret_name,
             region_id::text AS region_id, cost_owning_unit_id::text AS cost_owning_unit_id,
             provider_enterprise_id::text AS provider_enterprise_id
      FROM provider_org WHERE id = ${id}::uuid LIMIT 1
    `)
    const cur = [...rows][0]
    const notFound = () =>
      createError({
        statusCode: 404,
        statusMessage: 'Provider org not found',
        data: {
          type: 'https://tokenscope.example.com/errors/not-found',
          title: 'Provider org not found',
          status: 404,
          detail: 'No provider_org matches the supplied id.',
        },
      })
    if (!cur) throw notFound()
    const provider = cur.provider as Provider

    if (has('billing') && provider === 'github' && cutoverStatus === 'activated') {
      throw createError({
        statusCode: 409,
        statusMessage: 'Billing is not settable on a GitHub org once governance is activated',
        data: {
          type: 'https://tokenscope.example.com/errors/governance-activated',
          title: 'Billing is not settable on a GitHub org once governance is activated',
          status: 409,
          detail:
            'GitHub bills the enterprise, not the org. Set billing on the linked provider_enterprise instead.',
        },
      })
    }

    // why(security): a foreign-region denial must be the identical 404 an unknown id gets, or it is an existence oracle.
    if (cur.region_id) await requireRegionScopeOrNotFound(event, cur.region_id, notFound())
    else if (!isPlatformAdmin(caller.role)) platformAdminOnly('An unmapped provider org (no region) is estate-wide; only an Admin may write it.')

    const nextMode: ReconciliationMode = has('reconciliationMode')
      ? body.reconciliationMode!
      : (cur.reconciliation_mode as ReconciliationMode)
    const nextApiKind: AnthropicApiKind | null = has('apiKind')
      ? (body.apiKind ?? null)
      : (cur.api_kind as AnthropicApiKind | null)
    const nextCred: string | null = has('credentialSecretName')
      ? (body.credentialSecretName ?? null)
      : cur.credential_secret_name
    const nextRegionId: string | null = has('regionId') ? (body.regionId ?? null) : cur.region_id
    if (nextRegionId === null && !isPlatformAdmin(caller.role)) {
      platformAdminOnly('An unmapped provider org (no region) is estate-wide; only an Admin may write it.')
    }
    if (nextCred !== cur.credential_secret_name && !isPlatformAdmin(caller.role)) {
      platformAdminOnly('The credential namespace is deployment-wide; only an Admin may assign credentialSecretName.')
    }
    if (
      provider === 'anthropic' &&
      has('providerEnterpriseId') &&
      (body.providerEnterpriseId ?? null) !== cur.provider_enterprise_id &&
      !isPlatformAdmin(caller.role)
    ) {
      platformAdminOnly("Linking an Anthropic org to an enterprise can hand it the enterprise's key; only an Admin may change providerEnterpriseId on an Anthropic org.")
    }

    const apiKindErr = validateApiKindForProvider(provider, nextApiKind)
    if (apiKindErr) badRequest(apiKindErr)
    const credErr = validateReconciledCredential(provider, nextMode, nextCred)
    if (credErr) badRequest(credErr)

    if (
      provider === 'anthropic' &&
      nextApiKind &&
      nextCred &&
      (has('apiKind') || has('credentialSecretName'))
    ) {
      const key = readSecret('anthropic', nextCred)
      if (key) {
        const fmt = validateKeyFormat(nextApiKind, key)
        if (!fmt.ok) {
          badRequest(
            `the wired key for '${nextCred}' looks like a ${fmt.looksLike} key, which does not match api_kind '${nextApiKind}'`,
          )
        }
      }
    }

    if (has('regionId') && body.regionId != null) {
      const regRows = await tx.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM region WHERE id = ${body.regionId}::uuid LIMIT 1
      `)
      if (![...regRows][0]) {
        throw createError({
          statusCode: 404,
          statusMessage: 'Region not found',
          data: {
            type: 'https://tokenscope.example.com/errors/not-found',
            title: 'Region not found',
            status: 404,
            detail: 'No region matches regionId.',
          },
        })
      }
    }

    if (has('costOwningUnitId') && body.costOwningUnitId != null) {
      if (nextRegionId) {
        await assertOrgUnitInRegion(tx, {
          orgUnitId: body.costOwningUnitId,
          regionId: nextRegionId,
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
        WHERE id = ${body.costOwningUnitId}::uuid AND retired_at IS NULL LIMIT 1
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

    if (has('regionId') && !has('costOwningUnitId') && cur.cost_owning_unit_id && nextRegionId) {
      await assertOrgUnitInRegion(tx, {
        orgUnitId: cur.cost_owning_unit_id,
        regionId: nextRegionId,
        mustBeActive: true,
        statusMessage: 'the existing costOwningUnit does not live in the target region',
        data: {
          type: 'https://tokenscope.example.com/errors/unprocessable',
          title: 'Unprocessable',
          status: 422,
          detail:
            'Moving this org to another region would leave its Business Unit in the previous region. Re-point costOwningUnitId in the same request.',
        },
      })
    }

    if (has('providerEnterpriseId') && body.providerEnterpriseId != null) {
      const entRows = await tx.execute<{ provider: string }>(sql`
        SELECT provider FROM provider_enterprise WHERE id = ${body.providerEnterpriseId}::uuid LIMIT 1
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
      if (ent.provider !== provider) {
        badRequest(
          `providerEnterpriseId references a ${ent.provider} enterprise, but the org is ${provider}`,
        )
      }
    }

    const sets = []
    if (has('displayName')) sets.push(sql`display_name = ${body.displayName}`)
    if (has('reconciliationMode')) sets.push(sql`reconciliation_mode = ${nextMode}`)
    if (has('billing')) sets.push(sql`billing = ${body.billing}`)
    if (has('apiKind')) sets.push(sql`api_kind = ${nextApiKind}`)
    if (has('credentialSecretName')) sets.push(sql`credential_secret_name = ${nextCred}`)
    if (has('providerEnterpriseId'))
      sets.push(sql`provider_enterprise_id = ${body.providerEnterpriseId ?? null}::uuid`)
    if (has('regionId')) sets.push(sql`region_id = ${body.regionId ?? null}::uuid`)
    if (has('costOwningUnitId'))
      sets.push(sql`cost_owning_unit_id = ${body.costOwningUnitId ?? null}::uuid`)
    if (has('notes')) sets.push(sql`notes = ${body.notes ?? null}`)

    try {
      await tx.execute(sql`
        UPDATE provider_org SET ${sql.join(sets, sql`, `)} WHERE id = ${id}::uuid
      `)
    } catch (err: unknown) {
      translatePgConstraintError(err, {
        '23503': {
          status: 404,
          title: 'Enterprise not found',
          detail: 'The linked enterprise was deleted while updating the org.',
        },
      })
    }

    await recordAuditEvent(tx, {
      eventType: 'provider-org-updated',
      actorTeammateId: caller.teammateId,
      subjectKind: 'provider-org',
      subjectId: id,
      payload: {
        provider,
        external_org_id: cur.external_org_id,
        changed: {
          ...(has('displayName') ? { display_name: body.displayName } : {}),
          ...(has('reconciliationMode') ? { reconciliation_mode: nextMode } : {}),
          ...(has('billing') ? { billing: body.billing } : {}),
          ...(has('apiKind') ? { api_kind: nextApiKind } : {}),
          ...(has('credentialSecretName') ? { credential_secret_name: nextCred } : {}),
          ...(has('providerEnterpriseId')
            ? { provider_enterprise_id: body.providerEnterpriseId ?? null }
            : {}),
          ...(has('regionId') ? { region_id: body.regionId ?? null } : {}),
          ...(has('costOwningUnitId') ? { cost_owning_unit_id: body.costOwningUnitId ?? null } : {}),
          ...(has('notes') ? { notes: body.notes ?? null } : {}),
        },
      },
      ipAddress: ip,
      userAgent: ua,
    })

    const governanceRecompute = has('billing')
      ? await recomputeScopeNewestFirst(tx, { providerOrgId: id })
      : { complete: true }

    if (has('providerEnterpriseId')) {
      await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, () =>
        resweepProviderOrgReferences(tx, {
          providerOrgId: id,
          provider,
          externalOrgId: cur.external_org_id,
          providerEnterpriseId: body.providerEnterpriseId ?? null,
        }),
      )
    }

    return { id, updated: true, governanceRecompute }
  })
})
