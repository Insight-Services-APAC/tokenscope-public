import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { readSecret, readGithubAppKey, readOpenaiAdminKey } from '../../../../reconciliation/credentials'
import { requestClock } from '../../../../utils/request-clock'
import type { EnterpriseProvider } from '../../../../reconciliation/provider-validation'
import type { OpenaiBillingPlan } from '../../../../../shared/admin/openai-billing-plan'

interface Row extends Record<string, unknown> {
  id: string
  provider: EnterpriseProvider
  external_id: string
  display_name: string
  reconciliation_mode: string
  billing: string
  credential_secret_name: string | null
  github_app_id: string | null
  openai_billing_plan: OpenaiBillingPlan | null
  notes: string | null
  flat_seat_price_usd: string | null
  included_allowance_usd: string | null
  openai_last_pulled_at: string | null
  openai_latest_day: string | null
  openai_charged_from: string | null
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
           pe.openai_billing_plan,
           pe.notes,
           pe.flat_seat_price_usd::text AS flat_seat_price_usd,
           pe.included_allowance_usd::text AS included_allowance_usd,
           openai.last_pulled_at::text AS openai_last_pulled_at,
           openai.latest_day AS openai_latest_day,
           (SELECT lower(r)::text FROM unnest(pe.openai_charged) r WHERE upper_inf(r)) AS openai_charged_from,
           pe.overage_allocation_policy,
           (SELECT COUNT(*) FROM provider_org po WHERE po.provider_enterprise_id = pe.id)::text
             AS org_count
    FROM provider_enterprise pe
    LEFT JOIN LATERAL (
      SELECT max(pulled_at) AS last_pulled_at, max(usage_day)::text AS latest_day
      FROM openai_workspace_usage_day
      WHERE connection_id = pe.id AND pe.provider = 'openai' AND ${full}
    ) AS openai ON TRUE
    WHERE ${full} OR pe.provider <> 'openai'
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
    const credentialKind = r.provider === 'openai' ? 'openai-admin-key' : appMode ? 'github-app' : 'github-pat'
    return {
      id: r.id,
      provider: r.provider,
      externalId: r.external_id,
      displayName: r.display_name,
      reconciliationMode: r.reconciliation_mode,
      billing: r.billing,
      credentialSecretName: r.credential_secret_name,
      githubAppId: r.github_app_id,
      openaiBillingPlan: r.openai_billing_plan,
      openaiUsageCoverage: r.provider === 'openai'
        ? {
            lastPulledAt: r.openai_last_pulled_at ? new Date(r.openai_last_pulled_at).toISOString() : null,
            latestDay: r.openai_latest_day,
          }
        : null,
      openaiChargedFrom: r.openai_charged_from,
      credentialKind,
      notes: r.notes,
      flatSeatPriceUsd: r.flat_seat_price_usd != null ? Number(r.flat_seat_price_usd) : null,
      includedAllowanceUsd: r.included_allowance_usd != null ? Number(r.included_allowance_usd) : null,
      overageAllocationPolicy: r.overage_allocation_policy,
      orgCount: Number(r.org_count),
      keyPresent: r.provider === 'openai'
        ? readOpenaiAdminKey(r.credential_secret_name) != null
        : appMode
          ? readGithubAppKey(r.credential_secret_name) != null
          : readSecret(r.provider, r.credential_secret_name) != null,
    }
  })

  return { enterprises, total: enterprises.length, scope: 'full' as const, chargingMonthStart: `${requestClock(event).today.slice(0, 7)}-01` }
})
