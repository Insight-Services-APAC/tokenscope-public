import { z } from 'zod'
import { rateCardScopeKey } from '../admin/rate-card-scope'
import { parseOutboundUrl } from '../utils/outbound-url'
import { readCapped } from '../utils/read-capped'
import { resilientFetch } from '../utils/resilient-fetch'
import { RATE_REFRESH_FAILURE_WORDS, type RateRefreshFailure } from '../../shared/admin/rate-refresh'
import { PROVIDER_CAPABILITIES } from '../../shared/usage/provider-capabilities'

export const DEFAULT_RATE_REFRESH_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

const SOURCES = Object.values(PROVIDER_CAPABILITIES).flatMap(({ priceFile, tools }) => {
  const scope = rateCardScopeKey(tools[0]!)
  return priceFile && scope ? [{ ...priceFile, scope }] : []
})
const BY_PROVIDER = new Map(SOURCES.map((s) => [s.provider, s]))
export const RATE_REFRESH_SCOPES: readonly string[] = SOURCES.map((s) => s.scope)

const MAX_BYTES = 10 * 1024 * 1024
const TIMEOUT_MS = 30_000
const MAX_MODELS_PER_SCOPE = 400
const MAX_USD_PER_TOKEN = 0.01
const COST_DECIMALS = 8

export interface ListPrice {
  scope: string
  model: string
  unit: string
  cost: string
}

// why(security): the message is fixed words plus our own hint, never the remote answer, as it reaches run history and Health.
export class RateRefreshError extends Error {
  constructor(
    public readonly reason: RateRefreshFailure,
    hint?: string,
  ) {
    super(`Rate refresh failed: ${RATE_REFRESH_FAILURE_WORDS[reason]}${hint ? ` (${hint})` : ''}. The prices already on the cards stay in force.`)
    this.name = 'RateRefreshError'
  }
}

// why(security): on only when unset or exactly true, so any other word an installer types turns the outbound call off.
export function rateRefreshOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['', 'true'].includes((env.NUXT_RATE_REFRESH_ENABLED ?? '').trim().toLowerCase())
}

// why(invariant): decimal digits are moved, not multiplied, so 2e-7 a token is exactly 0.2 per 1M; past 8 decimals it rounds, as the column does.
export function perMillionTokens(perToken: number): string | null {
  if (!Number.isFinite(perToken) || Math.abs(perToken) > MAX_USD_PER_TOKEN) return null
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(perToken))
  if (!m) return null
  const frac = m[3] ?? ''
  const shift = 6 + COST_DECIMALS + Number(m[4] ?? 0) - frac.length
  const digits = BigInt(m[2]! + frac)
  const scale = 10n ** BigInt(Math.abs(shift))
  const units = shift >= 0 ? digits * scale : (digits + scale / 2n) / scale
  const text = units.toString().padStart(COST_DECIMALS + 1, '0')
  const decimals = text.slice(-COST_DECIMALS).replace(/0+$/, '')
  return `${m[1] && units > 0n ? '-' : ''}${text.slice(0, -COST_DECIMALS)}${decimals ? `.${decimals}` : ''}`
}

const costPerToken = z.number().transform((n, ctx) => {
  const cost = perMillionTokens(n)
  if (cost !== null) return cost
  ctx.addIssue({ code: 'custom', message: 'out of range' })
  return z.NEVER
})

const Entry = z.object({
  litellm_provider: z.string(),
  mode: z.enum(['chat', 'responses']),
  input_cost_per_token: costPerToken,
  output_cost_per_token: costPerToken,
  cache_read_input_token_cost: costPerToken.nullish(),
  cache_creation_input_token_cost: costPerToken.nullish(),
})

// why(invariant): an entry of ours that does not read whole gives no price at all, so its model keeps the prices it has.
// why(provider): the file prices some models by prompt length; a card line holds one price, the base one.
export function readPriceFile(file: unknown): ListPrice[] {
  const top = z.looseObject({}).safeParse(file)
  if (!top.success) throw new RateRefreshError('invalid')
  const prices: ListPrice[] = []
  const models = new Map<string, number>()
  for (const [key, value] of Object.entries(file as Record<string, unknown>)) {
    const entry = Entry.safeParse(value)
    if (!entry.success) continue
    const source = BY_PROVIDER.get(entry.data.litellm_provider)
    const model = source?.modelId.exec(key)?.[1]
    if (!source || !model) continue
    const { scope } = source
    models.set(scope, (models.get(scope) ?? 0) + 1)
    const units = [
      ['input', entry.data.input_cost_per_token],
      ['output', entry.data.output_cost_per_token],
      ['cache-read', entry.data.cache_read_input_token_cost],
      ['cache-write', entry.data.cache_creation_input_token_cost],
    ] as const
    for (const [unit, cost] of units) if (cost != null) prices.push({ scope, model, unit, cost })
  }
  if (SOURCES.some((s) => s.required && !models.has(s.scope))) throw new RateRefreshError('invalid')
  if ([...models.values()].some((n) => n > MAX_MODELS_PER_SCOPE)) throw new RateRefreshError('invalid')
  return prices
}

async function fetchBody(url: string): Promise<Buffer | null> {
  try {
    // why(security): a redirect is refused, never followed, so the configured host is the only one ever asked.
    const res = await resilientFetch(url, { headers: { accept: 'application/json' }, redirect: 'manual' }, { timeoutMs: TIMEOUT_MS })
    if (res.status === 200) return await readCapped(res, MAX_BYTES)
    await res.body?.cancel()
  } catch {
    throw new RateRefreshError('unreachable')
  }
  throw new RateRefreshError('unreachable')
}

export async function fetchListPrices(env: NodeJS.ProcessEnv = process.env): Promise<ListPrice[]> {
  const target = parseOutboundUrl((env.NUXT_RATE_REFRESH_URL ?? '').trim() || DEFAULT_RATE_REFRESH_URL)
  if ('problem' in target) {
    throw new RateRefreshError('unreachable', 'NUXT_RATE_REFRESH_URL must be an https address with no credentials, query or fragment')
  }
  const body = await fetchBody(target.url.href)
  if (!body) throw new RateRefreshError('unreadable')
  let file: unknown
  try {
    file = JSON.parse(body.toString('utf8'))
  } catch {
    throw new RateRefreshError('unreadable')
  }
  return readPriceFile(file)
}
