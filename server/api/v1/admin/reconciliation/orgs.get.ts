import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { resolveOrgApiKey } from '../../../../workers/analytics-poller'
import { readSecret } from '../../../../reconciliation/credentials'
import { apiKindLabel } from '../../../../anthropic/org-health'
import { isGovernanceActivated } from '../../../../governance/verdict'
import type { AnthropicApiKind } from '../../../../reconciliation/adapters/registry'

interface Row extends Record<string, unknown> {
  id: string
  provider: string
  external_org_id: string
  display_name: string
  api_kind: string | null
  credential_secret_name: string | null
  reconciliation_mode: string
  billing: string
  notes: string | null
  provider_enterprise_id: string | null
  enterprise_external_id: string | null
  enterprise_display_name: string | null
  enterprise_credential_secret_name: string | null
  region_id: string | null
  region_code: string | null
  cost_owning_unit_id: string | null
  cost_owning_unit_code: string | null
}

function narrowApiKind(value: string | null): AnthropicApiKind {
  return value === 'enterprise-analytics' ? 'enterprise-analytics' : 'claude-code-admin'
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')

  const regionClause =
    // why(rbac): provider_org has no RLS policy; this region clamp is the only gate.
    session.role === 'admin'
      ? sql`WHERE po.region_id IS NULL OR po.region_id = ${session.regionId}::uuid`
      : sql``

  const { governanceActivated, rows } = await withRequestRls(event, async (tx) => {
    const governanceActivated = await isGovernanceActivated(tx)
    const rows = await tx.execute<Row>(sql`
    SELECT po.id::text AS id,
           po.provider,
           po.external_org_id,
           po.display_name,
           po.api_kind,
           po.credential_secret_name,
           po.reconciliation_mode,
           po.billing,
           po.notes,
           po.provider_enterprise_id::text AS provider_enterprise_id,
           pe.external_id AS enterprise_external_id,
           pe.display_name AS enterprise_display_name,
           pe.credential_secret_name AS enterprise_credential_secret_name,
           po.region_id::text AS region_id,
           rg.code AS region_code,
           po.cost_owning_unit_id::text AS cost_owning_unit_id,
           cou.code AS cost_owning_unit_code
    FROM provider_org po
    LEFT JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    LEFT JOIN region rg ON rg.id = po.region_id
    LEFT JOIN org_unit cou ON cou.id = po.cost_owning_unit_id
    ${regionClause}
    ORDER BY po.provider, po.display_name
  `)
    return { governanceActivated, rows }
  })

  const orgs = []
  for (const r of [...rows]) {
    const enterprise = r.provider_enterprise_id
      ? {
          id: r.provider_enterprise_id,
          externalId: r.enterprise_external_id,
          displayName: r.enterprise_display_name,
        }
      : null

    if (r.provider === 'anthropic') {
      const apiKind = narrowApiKind(r.api_kind)
      const keyPresent = resolveOrgApiKey(r.credential_secret_name) != null
      orgs.push({
        id: r.id,
        provider: r.provider,
        externalOrgId: r.external_org_id,
        displayName: r.display_name,
        apiKind,
        apiKindLabel: apiKindLabel(apiKind),
        credentialSecretName: r.credential_secret_name,
        reconciliationMode: r.reconciliation_mode,
        billing: r.billing,
        notes: r.notes,
        providerEnterpriseId: r.provider_enterprise_id,
        enterprise,
        regionId: r.region_id,
        regionCode: r.region_code,
        costOwningUnitId: r.cost_owning_unit_id,
        costOwningUnitCode: r.cost_owning_unit_code,
        keyPresent,
      })
    } else {
      const keyPresent =
        readSecret('github', r.enterprise_credential_secret_name) != null
      orgs.push({
        id: r.id,
        provider: r.provider,
        externalOrgId: r.external_org_id,
        displayName: r.display_name,
        apiKind: null,
        apiKindLabel: null,
        credentialSecretName: null,
        reconciliationMode: r.reconciliation_mode,
        billing: governanceActivated ? null : r.billing,
        notes: r.notes,
        providerEnterpriseId: r.provider_enterprise_id,
        enterprise,
        regionId: r.region_id,
        regionCode: r.region_code,
        costOwningUnitId: r.cost_owning_unit_id,
        costOwningUnitCode: r.cost_owning_unit_code,
        keyPresent,
      })
    }
  }

  return { orgs, total: orgs.length }
})
