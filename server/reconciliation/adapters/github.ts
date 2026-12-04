import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../../drizzle/schema'
import type {
  Adapter,
  AdapterPullOptions,
  ReconciledLine,
  ReconcileCategory,
  SpendClass,
  IndicativeReason,
} from '../types'
import type { AdapterScope } from './registry'
import { GithubCopilotClient, type GithubSeat, type GithubUsageItem } from './github-client'
import { GithubAppAuth } from './github-app-auth'
import { reconciledTeammateLine } from './teammate-line'
import { createGovernanceKeyCache, resolveGithubGovernanceKey } from '../governance-keys'
import { loadGovernanceResolutionContext, resolveGithubVerdict } from '../../governance/verdict'

type Db = PostgresJsDatabase<typeof schema>

const AIC_USD_RATE = 0.01

const CODING_AGENT_SKU = /coding[\s_-]?agent|padawan|cloud[\s_-]?agent/i

export function categoriseSku(item: GithubUsageItem): ReconcileCategory {
  const label = `${item.product ?? ''} ${item.sku ?? ''}`
  return CODING_AGENT_SKU.test(label) ? 'copilot_coding_agent' : 'copilot_interactive'
}

export function seatLicenseOrg(seat: GithubSeat): string | null {
  if (seat.organization?.login) return seat.organization.login
  const team = seat.assigning_team
  if (typeof team === 'string') return team
  if (team && typeof team === 'object' && 'name' in team) return team.name
  return null
}

export interface DayKey {
  iso: string
  year: number
  month: number
  day: number
}

export function enumerateDays(startDate: string, endDate: string): DayKey[] {
  const out: DayKey[] = []
  const start = new Date(`${startDate}T00:00:00.000Z`)
  const end = new Date(`${endDate}T00:00:00.000Z`)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return out
  for (let d = new Date(start), guard = 0; d <= end && guard < 400; d.setUTCDate(d.getUTCDate() + 1), guard++) {
    out.push({
      iso: d.toISOString().slice(0, 10),
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
    })
  }
  return out
}

interface CategoryAgg {
  gross: number
  discount: number
  net: number
  grossAmount: number
}

export function normaliseSeatDay(args: {
  enterpriseRef: string
  teammateId: string
  licenseOrg: string | null
  periodDate: string
  chargebackExempt: boolean
  usageItems: GithubUsageItem[]
  login: string
}): ReconciledLine[] {
  const byCategory = new Map<ReconcileCategory, CategoryAgg>()
  for (const item of args.usageItems) {
    const category = categoriseSku(item)
    const agg = byCategory.get(category) ?? { gross: 0, discount: 0, net: 0, grossAmount: 0 }
    agg.gross += item.grossQuantity
    agg.discount += item.discountQuantity
    agg.net += item.netQuantity
    agg.grossAmount += item.grossAmount
    byCategory.set(category, agg)
  }

  const lines: ReconciledLine[] = []
  for (const [category, agg] of byCategory) {
    if (agg.gross <= 0) continue
    const rate = agg.grossAmount / agg.gross
    const spendClass: SpendClass = 'indicative'
    const indicativeReason: IndicativeReason = args.chargebackExempt
      ? 'chargeback-exempt'
      : 'copilot-pre-billing'

    lines.push(
      reconciledTeammateLine({
        provider: 'github',
        enterpriseRef: args.enterpriseRef,
        periodDate: args.periodDate,
        teammateId: args.teammateId,
        category,
        quantity: agg.gross,
        unitType: 'ai-credits',
        amountUsd: agg.grossAmount,
        rateUsdPerUnit: rate,
        spendClass,
        indicativeReason,
        licenseOrg: args.licenseOrg,
        facets: { gross: agg.gross, discount: agg.discount, net: agg.net },
        raw: { login: args.login, licenseOrg: args.licenseOrg, periodDate: args.periodDate, category, items: args.usageItems },
      }),
    )
  }
  return lines
}

export function normaliseMetricsCreditLine(args: {
  enterpriseRef: string
  teammateId: string
  periodDate: string
  credits: number
  login: string
  chargebackExempt: boolean
  raw: unknown
}): ReconciledLine {
  return reconciledTeammateLine({
    provider: 'github',
    enterpriseRef: args.enterpriseRef,
    periodDate: args.periodDate,
    teammateId: args.teammateId,
    category: 'copilot_interactive',
    quantity: args.credits,
    unitType: 'ai-credits',
    amountUsd: args.credits * AIC_USD_RATE,
    rateUsdPerUnit: AIC_USD_RATE,
    spendClass: 'indicative',
    indicativeReason: args.chargebackExempt ? 'chargeback-exempt' : 'copilot-pre-billing',
    licenseOrg: null,
    facets: { gross: args.credits, discount: 0, net: args.credits },
    raw: { login: args.login, periodDate: args.periodDate, credits: args.credits, record: args.raw },
  })
}

export async function resolveGithubRoster(
  db: PostgresJsDatabase<Record<string, unknown>>,
  enterpriseRef: string,
): Promise<Map<string, string>> {
  const rows = await db.execute<{ login: string; teammate_id: string }>(sql`
    SELECT DISTINCT ON (lower(identifier))
           lower(identifier) AS login, teammate_id::text AS teammate_id
    FROM teammate_identity_map
    WHERE system = 'github'
      AND (lower(enterprise_slug) = lower(${enterpriseRef}) OR enterprise_slug IS NULL)
    ORDER BY lower(identifier), (enterprise_slug IS NULL) ASC
  `)
  const map = new Map<string, string>()
  for (const r of rows) map.set(r.login, r.teammate_id)
  return map
}

export async function resolveGithubSelfOnlyLogins(
  db: PostgresJsDatabase<Record<string, unknown>>,
  enterpriseRef: string,
): Promise<Map<string, string>> {
  const rows = await db.execute<{ login: string; email: string }>(sql`
    SELECT DISTINCT ON (lower(s.identifier)) lower(s.identifier) AS login, t.email
    FROM teammate_identity_map s
    JOIN teammate t ON t.id = s.teammate_id
    WHERE s.system = 'github' AND s.enterprise_slug IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM teammate_identity_map e
        WHERE e.system = 'github' AND lower(e.enterprise_slug) = lower(${enterpriseRef})
          AND lower(e.identifier) = lower(s.identifier))
    ORDER BY lower(s.identifier), s.id
  `)
  return new Map(rows.map((r) => [r.login, r.email]))
}

export async function resolveEnterpriseForOrg(
  db: Db,
  githubOrg: string | null | undefined,
): Promise<string | null> {
  if (!githubOrg) return null
  const org = githubOrg.trim()
  if (!org) return null
  const rows = await db.execute<{ external_id: string }>(sql`
    SELECT pe.external_id AS external_id
    FROM provider_org po
    JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    WHERE po.provider = 'github'
      AND lower(po.external_org_id) = lower(${org})
      AND pe.provider = 'github'
    LIMIT 1
  `)
  const slug = rows[0]?.external_id
  return slug ? slug.toLowerCase() : null
}

type GithubPatClient = Pick<GithubCopilotClient, 'listSeats' | 'getAiCreditUsage'>
type GithubAppClient = Pick<GithubCopilotClient, 'getUserDailyCredits'>

class GithubAdapter implements Adapter {
  readonly provider = 'github' as const
  readonly enterpriseRef: string
  private readonly patClient?: GithubPatClient
  private readonly appClient?: GithubAppClient

  constructor(
    private readonly db: Db,
    scope: AdapterScope,
    clientOverride?: GithubPatClient | GithubAppClient,
  ) {
    this.enterpriseRef = scope.externalRef
    if (scope.credential.kind === 'github-app') {
      this.appClient =
        (clientOverride as GithubAppClient | undefined) ??
        GithubCopilotClient.withApp(
          scope.externalRef,
          new GithubAppAuth(scope.credential.appId!, scope.credential.value),
        )
    } else {
      this.patClient =
        (clientOverride as GithubPatClient | undefined) ??
        GithubCopilotClient.withPat(scope.externalRef, scope.credential.value)
    }
  }

  private async resolveRoster(): Promise<Map<string, string>> {
    return resolveGithubRoster(this.db, this.enterpriseRef)
  }

  async pull(opts: AdapterPullOptions): Promise<ReconciledLine[]> {
    const days = enumerateDays(opts.startDate, opts.endDate)
    if (days.length === 0) return []
    return this.appClient ? this.pullAppMetrics(days) : this.pullPatBilling(days)
  }

  private async pullPatBilling(days: DayKey[]): Promise<ReconciledLine[]> {
    const [seats, identityByLogin, ctx] = await Promise.all([
      this.patClient!.listSeats(),
      this.resolveRoster(),
      loadGovernanceResolutionContext(this.db),
    ])
    const govKeyCache = createGovernanceKeyCache()
    const lines: ReconciledLine[] = []

    // why(provider): ai_credit/usage is per-user across orgs: stage it once per login, or the engine sums it once per seat.
    const seenLogins = new Set<string>()

    for (const seat of seats) {
      const login = seat.assignee.login
      if (seenLogins.has(login.toLowerCase())) continue
      seenLogins.add(login.toLowerCase())
      const teammateId = identityByLogin.get(login.toLowerCase())
      if (!teammateId) continue

      const licenseOrg = seatLicenseOrg(seat)
      const govKey = await resolveGithubGovernanceKey(this.db, govKeyCache, {
        enterpriseSlug: this.enterpriseRef,
        licenseOrg,
      })
      const chargebackExempt = resolveGithubVerdict(ctx, {
        providerEnterpriseId: govKey.providerEnterpriseId,
        enterpriseSlug: this.enterpriseRef,
        licenseOrg,
      }).exempt

      for (const day of days) {
        let usage
        try {
          usage = await this.patClient!.getAiCreditUsage(login, day)
        } catch (err) {
          console.warn(`[github-adapter] ${this.enterpriseRef} ai_credit/usage failed for a seat on ${day.iso}: ${String(err)}`)
          continue
        }
        lines.push(
          ...normaliseSeatDay({
            enterpriseRef: this.enterpriseRef,
            teammateId,
            licenseOrg,
            periodDate: day.iso,
            chargebackExempt,
            usageItems: usage.usageItems,
            login,
          }),
        )
      }
    }
    return lines
  }

  private async pullAppMetrics(days: DayKey[]): Promise<ReconciledLine[]> {
    const [identityByLogin, ctx] = await Promise.all([this.resolveRoster(), loadGovernanceResolutionContext(this.db)])
    const govKeyCache = createGovernanceKeyCache()
    const govKey = await resolveGithubGovernanceKey(this.db, govKeyCache, { enterpriseSlug: this.enterpriseRef })
    const chargebackExempt = resolveGithubVerdict(ctx, {
      providerEnterpriseId: govKey.providerEnterpriseId,
      enterpriseSlug: this.enterpriseRef,
      licenseOrg: null,
    }).exempt
    const lines: ReconciledLine[] = []

    for (const day of days) {
      let rows
      try {
        rows = await this.appClient!.getUserDailyCredits(day.iso)
      } catch (err) {
        const detail = (err as { data?: { detail?: string } })?.data?.detail ?? String(err)
        console.warn(`[github-adapter] ${this.enterpriseRef} metrics users-1-day failed on ${day.iso}: ${detail}`)
        continue
      }
      for (const { login, credits, raw } of rows) {
        const teammateId = identityByLogin.get(login.toLowerCase())
        if (!teammateId) continue
        if (!Number.isFinite(credits) || credits <= 0) continue
        lines.push(
          normaliseMetricsCreditLine({
            enterpriseRef: this.enterpriseRef,
            teammateId,
            periodDate: day.iso,
            credits,
            login,
            chargebackExempt,
            raw,
          }),
        )
      }
    }
    return lines
  }
}

export function createGithubAdapter(db: Db, scope: AdapterScope): Adapter {
  return new GithubAdapter(db, scope)
}

export function createGithubAdapterWithClient(
  db: Db,
  scope: AdapterScope,
  client: GithubPatClient | GithubAppClient,
): Adapter {
  return new GithubAdapter(db, scope, client)
}
