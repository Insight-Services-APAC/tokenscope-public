import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { readSecret, readGithubAppKey } from '../../../../reconciliation/credentials'
import type { ReconcileProvider } from '../../../../reconciliation/types'

interface Row extends Record<string, unknown> {
  id: string
  provider: string
  external_id: string
  display_name: string
  reconciliation_mode: string
  billing: string
  credential_secret_name: string | null
  github_app_id: string | null
  notes: string | null
  flat_seat_price_usd: string | null
  included_allowance_usd: string | null
  overage_allocation_policy: string
  org_count: string
}

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const full = session.role === 'platform-admin'

  const rows = await withRequestRls(event, (tx) =>
    tx.execute<Row>(sql`
    SELECT pe.id::text AS id,
           pe.provider,
           pe.external_id,
           pe.display_name,
           pe.reconciliation_mode,
           pe.billing,
           pe.credential_secret_name,
           pe.github_app_id,
           pe.notes,
           pe.flat_seat_price_usd::text AS flat_seat_price_usd,
           pe.included_allowance_usd::text AS included_allowance_usd,
           pe.overage_allocation_policy,
           (SELECT COUNT(*) FROM provider_org po WHERE po.provider_enterprise_id = pe.id)::text
             AS org_count
    FROM provider_enterprise pe
    ORDER BY pe.provider, pe.display_name
  `),
  )

  if (!full) {
    const picker = [...rows].map((r) => ({
      id: r.id,
      provider: r.provider,
      externalId: r.external_id,
      displayName: r.display_name,
    }))
    return { enterprises: picker, total: picker.length, scope: 'picker' as const }
  }

  const enterprises = [...rows].map((r) => {
    const appMode = r.provider === 'github' && !!r.github_app_id?.trim()
    return {
      id: r.id,
      provider: r.provider,
      externalId: r.external_id,
      displayName: r.display_name,
      reconciliationMode: r.reconciliation_mode,
      billing: r.billing,
      credentialSecretName: r.credential_secret_name,
      githubAppId: r.github_app_id,
      credentialKind: appMode ? ('github-app' as const) : ('github-pat' as const),
      notes: r.notes,
      flatSeatPriceUsd: r.flat_seat_price_usd != null ? Number(r.flat_seat_price_usd) : null,
      includedAllowanceUsd: r.included_allowance_usd != null ? Number(r.included_allowance_usd) : null,
      overageAllocationPolicy: r.overage_allocation_policy,
      orgCount: Number(r.org_count),
      keyPresent: appMode
        ? readGithubAppKey(r.credential_secret_name) != null
        : readSecret(r.provider as ReconcileProvider, r.credential_secret_name) != null,
    }
  })

  return { enterprises, total: enterprises.length, scope: 'full' as const }
})
