import { z } from 'zod'
import { AnthropicHttpError, keyedFetch } from './keyed-fetch'
import { readRawPage, paramPairsOf, pathOf, type RawPage } from '../utils/raw-page'

const Actor = z
  .object({
    type: z.string(),
    user_id: z.string().nullish(),
    name: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    deleted: z.boolean().optional().default(false),
  })
  .passthrough()
export type EnterpriseActor = z.infer<typeof Actor>

const UsageRow = z
  .object({
    actor: Actor,
    product: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    uncached_input_tokens: z.number().int().nonnegative().optional().default(0),
    cache_creation: z
      .object({
        ephemeral_5m_input_tokens: z.number().int().nonnegative().optional().default(0),
        ephemeral_1h_input_tokens: z.number().int().nonnegative().optional().default(0),
      })
      .optional()
      .default({ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }),
    cache_read_input_tokens: z.number().int().nonnegative().optional().default(0),
    output_tokens: z.number().int().nonnegative().optional().default(0),
    total_tokens: z.number().int().nonnegative().optional().default(0),
    requests: z.number().int().nonnegative().optional().default(0),
    server_tool_use: z
      .object({ web_search_requests: z.number().int().nonnegative().nullish() })
      .passthrough()
      .nullish(),
    context_window: z.string().nullish(),
  })
  .passthrough()
export type EnterpriseUsageRow = z.infer<typeof UsageRow>

const UsageReport = z.object({
  organization_id: z.string().nullish(),
  data: z.array(UsageRow),
  has_more: z.boolean().optional().default(false),
  next_page: z.string().nullish(),
  data_refreshed_at: z.string().nullish(),
})
export type EnterpriseUsageReport = z.infer<typeof UsageReport>

const CostRow = z
  .object({
    actor: Actor,
    currency: z.string().optional(),
    amount: z.string(),
    list_amount: z.string().nullish(),
    cost_type: z.string().nullable().optional(),
    token_type: z.string().nullable().optional(),
    product: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    requests: z.number().int().nonnegative().nullish().transform((v) => v ?? 0),
    context_window: z.string().nullish(),
  })
  .passthrough()
export type EnterpriseCostRow = z.infer<typeof CostRow>

const CostReport = z.object({
  organization_id: z.string().nullish(),
  data: z.array(CostRow),
  has_more: z.boolean().optional().default(false),
  next_page: z.string().nullish(),
  data_refreshed_at: z.string().nullish(),
})
export type EnterpriseCostReport = z.infer<typeof CostReport>

export function centsStringToUsd(amount: string): number {
  const s = (amount ?? '').trim()
  if (!/^-?\d+(\.\d+)?$/.test(s)) return Number.NaN
  const neg = s.startsWith('-')
  const body = neg ? s.slice(1) : s
  const [intPart, fracPart = ''] = body.split('.')
  const digits = (intPart ?? '0') + fracPart
  const pointFromRight = fracPart.length + 2
  const padded = digits.padStart(pointFromRight + 1, '0')
  const cut = padded.length - pointFromRight
  const usdStr = `${padded.slice(0, cut)}.${padded.slice(cut)}`
  const n = Number(usdStr)
  return neg ? -n : n
}

export function sumUsageTokens(rows: EnterpriseUsageRow[]): number {
  let t = 0
  for (const r of rows) t += r.total_tokens
  return t
}

export function rfc3339Day(ts: string): string {
  return ts.slice(0, 10)
}

export function oneBucketAfter(startingAt: string): string {
  const d = new Date(startingAt)
  if (Number.isNaN(d.getTime())) return startingAt
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export interface EnterpriseReportOpts {
  startingAt: string
  endingAt?: string
  products?: string[]
  groupBy?: string[]
}

const MAX_PAGES = 100
const PAGE_LIMIT = 1000

export class AnthropicEnterpriseClient {
  constructor(
    private readonly endpoint: string,
    private readonly apiKey?: string,
  ) {}

  private headers(): Record<string, string> | undefined {
    return this.apiKey ? { 'x-api-key': this.apiKey } : undefined
  }

  private buildUrl(path: string, opts: EnterpriseReportOpts): string {
    const groupBy = opts.groupBy ?? ['product', 'model']
    const parts: string[] = [
      `starting_at=${encodeURIComponent(opts.startingAt)}`,
      `bucket_width=1d`,
      `limit=${PAGE_LIMIT}`,
    ]
    // why(provider): the API answers 400 when bucket_width is set without ending_at.
    parts.push(`ending_at=${encodeURIComponent(opts.endingAt ?? oneBucketAfter(opts.startingAt))}`)
    for (const g of groupBy) parts.push(`group_by[]=${encodeURIComponent(g)}`)
    for (const p of opts.products ?? []) parts.push(`products[]=${encodeURIComponent(p)}`)
    return `${this.endpoint}/v1/organizations/analytics/${path}?${parts.join('&')}`
  }

  private async *pages(base: string): AsyncGenerator<unknown> {
    let page: string | null = null
    for (let i = 0; i < MAX_PAGES; i++) {
      const url = page ? `${base}&page=${encodeURIComponent(page)}` : base
      const res = await keyedFetch(url, this.headers(), Boolean(this.apiKey))
      if (!res.ok) {
        throw new AnthropicHttpError('Anthropic enterprise analytics', res.status)
      }
      const json: unknown = await res.json()
      yield json
      const hasMore = (json as { has_more?: boolean }).has_more === true
      const nextPage = (json as { next_page?: string | null }).next_page
      if (!hasMore || !nextPage) return
      page = nextPage
    }
    throw new Error(`Anthropic enterprise analytics exceeded ${MAX_PAGES} pages — cursor loop?`)
  }

  async probe(startingAt: string): Promise<{ ok: boolean; status: number; parsed: boolean }> {
    const url = this.buildUrl('user_usage_report', { startingAt })
    try {
      const res = await keyedFetch(url, this.headers(), Boolean(this.apiKey))
      if (!res.ok) return { ok: false, status: res.status, parsed: false }
      try {
        UsageReport.parse(await res.json())
        return { ok: true, status: res.status, parsed: true }
      } catch {
        return { ok: false, status: res.status, parsed: false }
      }
    } catch {
      return { ok: false, status: 0, parsed: false }
    }
  }

  async rawReportPage(
    report: 'user_usage_report' | 'user_cost_report',
    opts: EnterpriseReportOpts,
  ): Promise<{ path: string; params: Array<[string, string]>; page: RawPage }> {
    const url = this.buildUrl(report, opts)
    const res = await keyedFetch(url, this.headers(), Boolean(this.apiKey))
    return {
      path: pathOf(url),
      params: paramPairsOf(url),
      page: await readRawPage(res, { secrets: [this.apiKey] }),
    }
  }

  async getUserUsageReport(opts: EnterpriseReportOpts): Promise<EnterpriseUsageReport> {
    const base = this.buildUrl('user_usage_report', opts)
    const data: EnterpriseUsageReport['data'] = []
    let organizationId: string | null | undefined
    let dataRefreshedAt: string | null | undefined
    for await (const raw of this.pages(base)) {
      const parsed = UsageReport.parse(raw)
      data.push(...parsed.data)
      organizationId ??= parsed.organization_id
      dataRefreshedAt = parsed.data_refreshed_at ?? dataRefreshedAt
    }
    return {
      organization_id: organizationId ?? null,
      data,
      has_more: false,
      next_page: null,
      data_refreshed_at: dataRefreshedAt ?? null,
    }
  }

  async getUserCostReport(opts: EnterpriseReportOpts): Promise<EnterpriseCostReport> {
    const base = this.buildUrl('user_cost_report', opts)
    const data: EnterpriseCostReport['data'] = []
    let organizationId: string | null | undefined
    let dataRefreshedAt: string | null | undefined
    for await (const raw of this.pages(base)) {
      const parsed = CostReport.parse(raw)
      data.push(...parsed.data)
      organizationId ??= parsed.organization_id
      dataRefreshedAt = parsed.data_refreshed_at ?? dataRefreshedAt
    }
    return {
      organization_id: organizationId ?? null,
      data,
      has_more: false,
      next_page: null,
      data_refreshed_at: dataRefreshedAt ?? null,
    }
  }
}
