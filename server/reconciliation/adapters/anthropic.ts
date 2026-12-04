import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../../drizzle/schema'
import {
  AnthropicAnalyticsClient,
  daysInclusive,
  recordEmail,
  recordDate,
  sumRecordTokens,
  sumRecordCostUsd,
} from '../../anthropic/client'
import {
  AnthropicEnterpriseClient,
  centsStringToUsd,
  type EnterpriseUsageRow,
  type EnterpriseCostRow,
} from '../../anthropic/enterprise-client'
import type { Adapter, ReconciledLine } from '../types'
import type { AdapterScope } from './registry'
import { reconciledTeammateLine } from './teammate-line'

type Db = PostgresJsDatabase<typeof schema>

function costCategory(description: string | null | undefined): 'web_search' | 'code_execution' | null {
  const d = (description ?? '').toLowerCase()
  if (d.includes('code execution')) return 'code_execution'
  if (d.includes('web search')) return 'web_search'
  return null
}

export function createAnthropicAdapter(db: Db, scope: AdapterScope): Adapter {
  const teammateCache = new Map<string, string | null>()

  async function resolveTeammate(email: string): Promise<string | null> {
    const key = email.toLowerCase()
    if (teammateCache.has(key)) return teammateCache.get(key)!
    const [row] = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM teammate
       WHERE lower(email) = lower(${email}) AND NOT provisional
       ORDER BY id LIMIT 1
    `)
    const id = row?.id ?? null
    teammateCache.set(key, id)
    return id
  }

  async function pullClaudeCodeAdmin(opts: { startDate: string; endDate: string }): Promise<ReconciledLine[]> {
    const endpoint = process.env.NUXT_ANTHROPIC_API_ENDPOINT
    if (!endpoint) return []
    const client = new AnthropicAnalyticsClient(endpoint, scope.credential.value)
    const lines: ReconciledLine[] = []

    for (const day of daysInclusive(opts.startDate, opts.endDate)) {
      const report = await client.getClaudeCodeUsage({ startingAt: day })
      for (const rec of report.data) {
        const email = recordEmail(rec)
        if (!email) continue
        const teammateId = await resolveTeammate(email)
        if (!teammateId) continue
        const tokens = sumRecordTokens(rec)
        const usd = sumRecordCostUsd(rec)
        lines.push(
          reconciledTeammateLine({
            provider: 'anthropic',
            enterpriseRef: scope.externalRef,
            periodDate: recordDate(rec),
            teammateId,
            category: 'model_tokens',
            quantity: tokens,
            unitType: 'tokens',
            amountUsd: usd,
            spendClass: 'estimated',
            raw: rec,
          }),
        )
      }
    }

    try {
      const cost = await client.getCostReport({ startingAt: opts.startDate, endingAt: opts.endDate })
      for (const bucket of cost.data) {
        const periodDate = bucket.starting_at.slice(0, 10)
        for (const r of bucket.results) {
          const category = costCategory(r.description)
          if (!category) continue
          const usd = Number(r.amount) / 100
          if (!Number.isFinite(usd) || usd <= 0) continue
          lines.push({
            provider: 'anthropic',
            enterpriseRef: scope.externalRef,
            licenseOrg: null,
            periodDate,
            subject: { kind: 'org', costOwningUnitId: null },
            category,
            unit: { quantity: 0, unitType: 'tokens' },
            rateUsdPerUnit: '0',
            amountUsd: usd.toFixed(6),
            spendClass: 'estimated',
            raw: r,
          })
        }
      }
    } catch (err) {
      console.warn(`[anthropic-adapter] cost_report skipped for ${scope.externalRef}: ${String(err)}`)
    }

    return lines
  }

  async function pullEnterpriseAnalytics(opts: { startDate: string; endDate: string }): Promise<ReconciledLine[]> {
    const endpoint = process.env.NUXT_ANTHROPIC_API_ENDPOINT
    if (!endpoint) return []
    const client = new AnthropicEnterpriseClient(endpoint, scope.credential.value)
    const lines: ReconciledLine[] = []

    for (const day of daysInclusive(opts.startDate, opts.endDate)) {
      const startingAt = `${day}T00:00:00Z`
      const next = new Date(`${day}T00:00:00.000Z`)
      next.setUTCDate(next.getUTCDate() + 1)
      const endingAt = next.toISOString().replace(/\.\d{3}Z$/, 'Z')

      const usageGroupBy = ['product', 'model']
      const costGroupBy = ['product', 'model', 'cost_type']
      // why(provider): The Enterprise API caps at 60 RPM org-wide, shared with reconciliation-sync, so usage and cost calls run serially.
      const usage = await client.getUserUsageReport({ startingAt, endingAt, groupBy: usageGroupBy })
      const cost = await client.getUserCostReport({ startingAt, endingAt, groupBy: costGroupBy })

      interface ProductAgg {
        email: string
        product: string
        tokens: number
        usd: number
        usageRows: EnterpriseUsageRow[]
        costRows: EnterpriseCostRow[]
      }
      interface TeammateAgg {
        teammateId: string
        tokens: number
        usd: number
        products: Map<string, ProductAgg>
      }
      const byTeammate = new Map<string, TeammateAgg>()
      interface ToolCostAgg {
        category: 'web_search' | 'code_execution'
        usd: number
        rows: EnterpriseCostRow[]
      }
      const toolCostByCategory = new Map<'web_search' | 'code_execution', ToolCostAgg>()

      const ensureProduct = (agg: TeammateAgg, email: string, product: string): ProductAgg => {
        let p = agg.products.get(product)
        if (!p) {
          p = { email, product, tokens: 0, usd: 0, usageRows: [], costRows: [] }
          agg.products.set(product, p)
        }
        return p
      }

      const resolveActor = async (
        actor: { email?: string | null; deleted?: boolean },
      ): Promise<string | null> => {
        if (!actor.email || actor.deleted) return null
        return resolveTeammate(actor.email)
      }

      for (const row of usage.data) {
        const teammateId = await resolveActor(row.actor)
        if (!teammateId) continue
        const email = row.actor.email!
        const agg = byTeammate.get(teammateId) ?? {
          teammateId,
          tokens: 0,
          usd: 0,
          products: new Map<string, ProductAgg>(),
        }
        const product = row.product ?? 'unknown'
        const p = ensureProduct(agg, email, product)
        p.tokens += row.total_tokens
        p.usageRows.push(row)
        agg.tokens += row.total_tokens
        byTeammate.set(teammateId, agg)
      }

      for (const row of cost.data) {
        const usd = centsStringToUsd(row.amount)
        if (!Number.isFinite(usd)) {
          console.warn(`[anthropic-adapter] enterprise non-numeric cost amount skipped for ${day}`)
          continue
        }
        const toolCat =
          row.cost_type === 'web_search' ? 'web_search'
          : row.cost_type === 'code_execution' ? 'code_execution'
          : null
        if (toolCat) {
          const t = toolCostByCategory.get(toolCat) ?? { category: toolCat, usd: 0, rows: [] }
          t.usd += usd
          t.rows.push(row)
          toolCostByCategory.set(toolCat, t)
          continue
        }
        const teammateId = await resolveActor(row.actor)
        if (!teammateId) continue
        const email = row.actor.email!
        const agg = byTeammate.get(teammateId) ?? {
          teammateId,
          tokens: 0,
          usd: 0,
          products: new Map<string, ProductAgg>(),
        }
        const product = row.product ?? 'unknown'
        const p = ensureProduct(agg, email, product)
        p.usd += usd
        p.costRows.push(row)
        agg.usd += usd
        byTeammate.set(teammateId, agg)
      }

      for (const agg of byTeammate.values()) {
        const perProduct = [...agg.products.values()].map((p) => ({
          product: p.product,
          tokens: p.tokens,
          usd: Number(p.usd.toFixed(6)),
          usage: p.usageRows,
          cost: p.costRows,
        }))
        lines.push(
          reconciledTeammateLine({
            provider: 'anthropic',
            enterpriseRef: scope.externalRef,
            periodDate: day,
            teammateId: agg.teammateId,
            category: 'model_tokens',
            quantity: agg.tokens,
            unitType: 'tokens',
            amountUsd: agg.usd,
            spendClass: 'estimated',
            raw: { email: [...agg.products.values()][0]?.email ?? null, day, perProduct },
          }),
        )
      }

      for (const t of toolCostByCategory.values()) {
        lines.push({
          provider: 'anthropic',
          enterpriseRef: scope.externalRef,
          licenseOrg: null,
          periodDate: day,
          subject: { kind: 'org', costOwningUnitId: null },
          category: t.category,
          unit: { quantity: 0, unitType: 'tokens' },
          rateUsdPerUnit: '0',
          amountUsd: t.usd.toFixed(6),
          spendClass: 'estimated',
          raw: { day, category: t.category, cost: t.rows },
        })
      }
    }

    return lines
  }

  return {
    provider: 'anthropic',
    enterpriseRef: scope.externalRef,
    async pull(opts): Promise<ReconciledLine[]> {
      if (scope.apiKind === 'enterprise-analytics') {
        return pullEnterpriseAnalytics(opts)
      }
      return pullClaudeCodeAdmin(opts)
    },
  }
}
