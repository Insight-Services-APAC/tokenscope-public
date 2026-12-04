import { defineEventHandler, getValidatedQuery, createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { requireRole } from '../../../../../auth/rbac'
import { withRequestRls } from '../../../../../db/request-rls'
import { computeOrgHealth, type AnthropicOrgRow } from '../../../../../anthropic/org-health'
import type { AnthropicApiKind } from '../../../../../reconciliation/adapters/registry'

const Query = z.object({
  org: z.string().max(200).optional(),
})

interface Row extends Record<string, unknown> {
  external_org_id: string
  display_name: string
  api_kind: string
  credential_secret_name: string | null
  reconciliation_mode: string
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const query = await getValidatedQuery(event, (data) => {
    const parsed = Query.safeParse(data)
    if (!parsed.success) {
      throw createError({ statusCode: 400, statusMessage: 'invalid query parameter' })
    }
    return parsed.data
  })
  const orgClause = query.org ? sql`AND external_org_id = ${query.org}` : sql``
  const rows = await withRequestRls(event, (tx) =>
    tx.execute<Row>(sql`
      SELECT external_org_id, display_name, api_kind, credential_secret_name,
             reconciliation_mode
      FROM provider_org
      WHERE provider = 'anthropic' ${orgClause}
      ORDER BY display_name
    `),
  )

  const endpoint = process.env.NUXT_ANTHROPIC_API_ENDPOINT || undefined

  const orgRows: AnthropicOrgRow[] = [...rows].map((r) => {
    const apiKind: AnthropicApiKind =
      r.api_kind === 'enterprise-analytics' ? 'enterprise-analytics' : 'claude-code-admin'
    return {
      externalOrgId: r.external_org_id,
      displayName: r.display_name,
      apiKind,
      credentialSecretName: r.credential_secret_name,
      reconciliationMode: r.reconciliation_mode,
    }
  })

  const orgs = []
  for (const org of orgRows) {
    orgs.push(await computeOrgHealth(org, { endpoint }))
  }

  return { orgs, total: orgs.length, endpointConfigured: endpoint != null }
})
