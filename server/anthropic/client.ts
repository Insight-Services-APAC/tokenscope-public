import { z } from 'zod'
import { AnthropicHttpError, keyedFetch } from './keyed-fetch'
import { readRawPage, paramPairsOf, pathOf, type RawPage } from '../utils/raw-page'

export function daysInclusive(start: string, end: string): string[] {
  const out: string[] = []
  const d = new Date(`${start}T00:00:00.000Z`)
  const last = new Date(`${end}T00:00:00.000Z`)
  for (let i = 0; i < 367 && d.getTime() <= last.getTime(); i++) {
    out.push(d.toISOString().slice(0, 10))
    d.setUTCDate(d.getUTCDate() + 1)
  }
  return out
}

const ModelBreakdown = z.object({
  model: z.string(),
  tokens: z.object({
    input: z.number().int().nonnegative().optional().default(0),
    output: z.number().int().nonnegative().optional().default(0),
    cache_read: z.number().int().nonnegative().optional().default(0),
    cache_creation: z.number().int().nonnegative().optional().default(0),
  }),
  estimated_cost: z
    .object({
      currency: z.string().optional(),
      amount: z.number(),
    })
    .optional(),
})
export type AnthropicModelBreakdown = z.infer<typeof ModelBreakdown>

const Actor = z
  .object({
    type: z.string(),
    email_address: z.string().nullish(),
    api_key_name: z.string().nullish(),
  })
  .passthrough()

const UsageRecord = z
  .object({
    date: z.string(),
    actor: Actor,
    organization_id: z.string().nullish(),
    customer_type: z.string().nullish(),
    terminal_type: z.string().nullish(),
    model_breakdown: z.array(ModelBreakdown).default([]),
  })
  .passthrough()

const UsageReport = z.object({
  data: z.array(UsageRecord),
  has_more: z.boolean(),
  next_page: z.string().nullish(),
})

export type UsageReport = z.infer<typeof UsageReport>
export type UsageRecord = z.infer<typeof UsageRecord>

export function recordEmail(rec: UsageRecord): string | null {
  if (rec.actor.type === 'user_actor') return rec.actor.email_address ?? null
  return rec.actor.email_address ?? null
}

export function recordDate(rec: UsageRecord): string {
  return rec.date.slice(0, 10)
}

export function sumRecordTokens(rec: UsageRecord): number {
  let total = 0
  for (const m of rec.model_breakdown) {
    total += m.tokens.input + m.tokens.output + m.tokens.cache_read + m.tokens.cache_creation
  }
  return total
}

export function sumRecordInputTokens(rec: UsageRecord): number {
  let t = 0
  for (const m of rec.model_breakdown) t += m.tokens.input
  return t
}

export function sumRecordOutputTokens(rec: UsageRecord): number {
  let t = 0
  for (const m of rec.model_breakdown) t += m.tokens.output
  return t
}

export function sumRecordCostUsd(rec: UsageRecord): number {
  let cents = 0
  for (const m of rec.model_breakdown) {
    if (m.estimated_cost) cents += m.estimated_cost.amount
  }
  return cents / 100
}

const CostResult = z
  .object({
    currency: z.string().optional(),
    amount: z.string(),
    description: z.string().nullish(),
    workspace_id: z.string().nullish(),
  })
  .passthrough()
const CostBucket = z.object({
  starting_at: z.string(),
  ending_at: z.string().optional(),
  results: z.array(CostResult),
})
const CostReport = z.object({
  data: z.array(CostBucket),
  has_more: z.boolean().optional().default(false),
  next_page: z.string().nullish(),
})
export type CostReport = z.infer<typeof CostReport>

const MAX_PAGES = 100

const PAGE_LIMIT = 1000

export class AnthropicAnalyticsClient {
  constructor(
    private readonly endpoint: string,
    private readonly apiKey?: string,
  ) {}

  private get(url: string): Promise<Response> {
    return keyedFetch(url, this.headers(), Boolean(this.apiKey))
  }

  private headers(): Record<string, string> | undefined {
    return this.apiKey
      ? { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' }
      : undefined
  }

  private claudeCodeUrl(startingAt: string, limit: number): string {
    return (
      `${this.endpoint}/v1/organizations/usage_report/claude_code` +
      `?starting_at=${encodeURIComponent(startingAt)}` +
      `&limit=${limit}`
    )
  }

  async getClaudeCodeUsage(opts: { startingAt: string; endingAt?: string }): Promise<UsageReport> {
    const base = this.claudeCodeUrl(opts.startingAt, PAGE_LIMIT)
    const data: UsageReport['data'] = []
    let page: string | null = null
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await this.get(page ? `${base}&page=${encodeURIComponent(page)}` : base)
      if (!res.ok) {
        throw new AnthropicHttpError('Anthropic claude_code usage report', res.status)
      }
      const parsed = UsageReport.parse(await res.json())
      data.push(...parsed.data)
      if (!parsed.has_more || !parsed.next_page) {
        return { data, has_more: false, next_page: null }
      }
      page = parsed.next_page
    }
    throw new Error(`Anthropic claude_code usage report exceeded ${MAX_PAGES} pages — cursor loop?`)
  }

  async probe(startingAt: string): Promise<{ ok: boolean; status: number; parsed: boolean }> {
    const url = this.claudeCodeUrl(startingAt, 1)
    try {
      const res = await this.get(url)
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

  async rawClaudeCodeUsagePage(opts: {
    startingAt: string
    limit: number
  }): Promise<{ path: string; params: Array<[string, string]>; page: RawPage }> {
    const url = this.claudeCodeUrl(opts.startingAt, opts.limit)
    const res = await this.get(url)
    return {
      path: pathOf(url),
      params: paramPairsOf(url),
      page: await readRawPage(res, { secrets: [this.apiKey] }),
    }
  }

  async getCostReport(opts: { startingAt: string; endingAt: string }): Promise<CostReport> {
    const base =
      `${this.endpoint}/v1/organizations/cost_report` +
      `?starting_at=${encodeURIComponent(opts.startingAt)}` +
      `&ending_at=${encodeURIComponent(opts.endingAt)}` +
      `&bucket_width=1d` +
      `&group_by[]=description`
    const data: CostReport['data'] = []
    let page: string | null = null
    for (let i = 0; i < MAX_PAGES; i++) {
      const res = await this.get(page ? `${base}&page=${encodeURIComponent(page)}` : base)
      if (!res.ok) {
        throw new Error(`Anthropic cost report HTTP ${res.status}`)
      }
      const parsed = CostReport.parse(await res.json())
      data.push(...parsed.data)
      if (!parsed.has_more || !parsed.next_page) {
        return { data, has_more: false, next_page: null }
      }
      page = parsed.next_page
    }
    throw new Error(`Anthropic cost report exceeded ${MAX_PAGES} pages — cursor loop?`)
  }
}

export function getAnthropicClient(): AnthropicAnalyticsClient {
  const endpoint = process.env.NUXT_ANTHROPIC_API_ENDPOINT
  if (!endpoint) {
    throw new Error(
      'NUXT_ANTHROPIC_API_ENDPOINT not set — poller cannot reach the synthetic Anthropic API',
    )
  }
  return new AnthropicAnalyticsClient(endpoint)
}
