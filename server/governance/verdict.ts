import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import {
  chargebackExemptOrgSet,
  isChargebackExemptOrg,
  chargebackExemptEnterpriseSet,
  isChargebackExemptEnterprise,
} from '../reconciliation/legacy-chargeback-heuristic'

type Db = PostgresJsDatabase<typeof schema>
type SqlRunner = Pick<Db, 'execute'>

export type Billing = 'billed' | 'tracked'

export type VerdictSource =
  | 'legacy-heuristic'
  | 'governance:billed'
  | 'governance:tracked'
  | 'unresolved'

export interface Verdict {
  exempt: boolean
  source: VerdictSource
}

export interface GovernanceResolutionContext {
  activated: boolean
  enterpriseBillingById: ReadonlyMap<string, Billing>
  orgBillingById: ReadonlyMap<string, Billing>
  legacyExemptOrgs: ReadonlySet<string>
  legacyExemptEnterprises: ReadonlySet<string>
}

export async function isGovernanceActivated(db: SqlRunner): Promise<boolean> {
  const rows = await db.execute<{ status: string }>(sql`
    SELECT status FROM governance_cutover_state WHERE id = 1
  `)
  return rows[0]?.status === 'activated'
}

export async function loadGovernanceResolutionContext(db: SqlRunner): Promise<GovernanceResolutionContext> {
  const [activated, entRows, orgRows] = await Promise.all([
    isGovernanceActivated(db),
    db.execute<{ id: string; billing: Billing }>(sql`SELECT id::text AS id, billing FROM provider_enterprise`),
    db.execute<{ id: string; billing: Billing }>(sql`SELECT id::text AS id, billing FROM provider_org`),
  ])
  return {
    activated,
    enterpriseBillingById: new Map(entRows.map((r) => [r.id, r.billing])),
    orgBillingById: new Map(orgRows.map((r) => [r.id, r.billing])),
    legacyExemptOrgs: chargebackExemptOrgSet(),
    legacyExemptEnterprises: chargebackExemptEnterpriseSet(),
  }
}

function billingVerdict(b: Billing): Verdict {
  return b === 'tracked' ? { exempt: true, source: 'governance:tracked' } : { exempt: false, source: 'governance:billed' }
}

export function resolveGithubVerdict(
  ctx: GovernanceResolutionContext,
  args: { providerEnterpriseId: string | null; enterpriseSlug: string; licenseOrg: string | null },
): Verdict {
  if (ctx.activated) {
    if (!args.providerEnterpriseId) return { exempt: true, source: 'unresolved' }
    const b = ctx.enterpriseBillingById.get(args.providerEnterpriseId)
    if (!b) return { exempt: true, source: 'unresolved' }
    return billingVerdict(b)
  }
  const exempt =
    args.licenseOrg != null
      ? isChargebackExemptOrg(args.licenseOrg, ctx.legacyExemptOrgs as Set<string>)
      : isChargebackExemptEnterprise(args.enterpriseSlug, ctx.legacyExemptEnterprises as Set<string>)
  return { exempt, source: 'legacy-heuristic' }
}

export function resolveAnthropicVerdict(
  ctx: GovernanceResolutionContext,
  args: { providerOrgId: string | null },
): Verdict {
  if (ctx.activated) {
    if (!args.providerOrgId) return { exempt: true, source: 'unresolved' }
    const b = ctx.orgBillingById.get(args.providerOrgId)
    if (!b) return { exempt: true, source: 'unresolved' }
    return billingVerdict(b)
  }
  return { exempt: false, source: 'legacy-heuristic' }
}
