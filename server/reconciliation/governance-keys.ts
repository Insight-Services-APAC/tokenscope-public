import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

export interface GovernanceKeyRef {
  providerOrgId: string | null
  providerEnterpriseId: string | null
}

const UNRESOLVED: GovernanceKeyRef = { providerOrgId: null, providerEnterpriseId: null }

export function createGovernanceKeyCache(): Map<string, GovernanceKeyRef> {
  return new Map()
}

export async function resolveAnthropicGovernanceKey(
  db: Db,
  cache: Map<string, GovernanceKeyRef>,
  externalOrgId: string | null | undefined,
): Promise<GovernanceKeyRef> {
  if (!externalOrgId) return UNRESOLVED
  const cacheKey = `anthropic:${externalOrgId.toLowerCase()}`
  const cached = cache.get(cacheKey)
  if (cached) return cached
  const rows = await db.execute<{ id: string; provider_enterprise_id: string | null }>(sql`
    SELECT id::text AS id, provider_enterprise_id::text AS provider_enterprise_id
    FROM provider_org
    WHERE provider = 'anthropic' AND lower(external_org_id) = lower(${externalOrgId})
    LIMIT 1
  `)
  const row = rows[0]
  const ref: GovernanceKeyRef = row
    ? { providerOrgId: row.id, providerEnterpriseId: row.provider_enterprise_id }
    : UNRESOLVED
  cache.set(cacheKey, ref)
  return ref
}

export async function resolveGithubGovernanceKey(
  db: Db,
  cache: Map<string, GovernanceKeyRef>,
  args: { enterpriseSlug: string; licenseOrg?: string | null },
): Promise<GovernanceKeyRef> {
  const cacheKey = `github:${args.enterpriseSlug.toLowerCase()}:${(args.licenseOrg ?? '').toLowerCase()}`
  const cached = cache.get(cacheKey)
  if (cached) return cached

  const entRows = await db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM provider_enterprise
    WHERE provider = 'github' AND lower(external_id) = lower(${args.enterpriseSlug})
    LIMIT 1
  `)
  const providerEnterpriseId = entRows[0]?.id ?? null

  let providerOrgId: string | null = null
  if (providerEnterpriseId && args.licenseOrg) {
    const orgRows = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM provider_org
      WHERE provider = 'github' AND provider_enterprise_id = ${providerEnterpriseId}::uuid
        AND (lower(external_org_id) = lower(${args.licenseOrg}) OR lower(display_name) = lower(${args.licenseOrg}))
      LIMIT 1
    `)
    providerOrgId = orgRows[0]?.id ?? null
  }

  const ref: GovernanceKeyRef = { providerOrgId, providerEnterpriseId }
  cache.set(cacheKey, ref)
  return ref
}

export async function resolveGovernanceKeyForLine(
  db: Db,
  cache: Map<string, GovernanceKeyRef>,
  line: { provider: 'anthropic' | 'github'; enterpriseRef: string; licenseOrg: string | null },
): Promise<GovernanceKeyRef> {
  return line.provider === 'anthropic'
    ? resolveAnthropicGovernanceKey(db, cache, line.enterpriseRef)
    : resolveGithubGovernanceKey(db, cache, { enterpriseSlug: line.enterpriseRef, licenseOrg: line.licenseOrg })
}
