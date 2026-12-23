import type { AiToolClass } from './me-ai-budget'

export type ProviderFamily = 'claude' | 'copilot' | 'm365' | 'codex'

// why(provider): the provider ids below are the provider of a fact row, and the tier card's arms; each belongs to one family, and what the card may say of an arm follows from that family's sources, never from the id. Kept free of the table's SQL helpers so a page can import it.
export const EXPOSURE_PROVIDER_FAMILY: Readonly<Record<string, ProviderFamily>> = {
  anthropic: 'claude',
  github: 'copilot',
  openai: 'codex',
}

// why(provider): the provider id a family is billed under (the AI budget's tool key for Copilot is its provider), so a page that wants the Copilot column asks for the family and never writes the id.
export const providerOfFamily = (family: ProviderFamily): string | null =>
  Object.keys(EXPOSURE_PROVIDER_FAMILY).find((p) => EXPOSURE_PROVIDER_FAMILY[p] === family) ?? null

// why(provider): the sources a developer works in by hand, in the order FinOps, Practice shows them. Each is a key of the capabilities table, which also holds what each one gives per habit.
export const PRACTICE_SOURCES = ['claude-code', 'copilot-interactive', 'codex'] as const
export type PracticeSource = (typeof PRACTICE_SOURCES)[number]

export const PRACTICE_SOURCE_NAMES: Readonly<Record<PracticeSource, string>> = {
  'claude-code': 'Claude Code',
  'copilot-interactive': 'GitHub Copilot',
  codex: 'Codex',
}

// why(provider): `rowWithoutSpend` is what draws the tool's row with no recorded spend, and `card` what the opened row adds: where its price came from, or the credits used.
export interface ToolRowRules {
  rowWithoutSpend: 'engagement' | 'rate-card' | null
  card: 'price-source' | 'credits' | null
  estimated: boolean
  serviceLimits: boolean
}

const PLAIN_ROW: ToolRowRules = { rowWithoutSpend: null, card: null, estimated: false, serviceLimits: false }

// why(provider): GitHub reports engagement on days with no spend, Codex is priced from a rate card that can lack a rate, and Microsoft reports credits an admin prices, with limits per service.
export const TOOL_ROW_RULES: Readonly<Record<AiToolClass, ToolRowRules>> = {
  claude: PLAIN_ROW,
  'github-copilot': { ...PLAIN_ROW, rowWithoutSpend: 'engagement' },
  'm365-copilot': { ...PLAIN_ROW, card: 'credits', estimated: true, serviceLimits: true },
  codex: { ...PLAIN_ROW, rowWithoutSpend: 'rate-card', card: 'price-source' },
  other: PLAIN_ROW,
}

// why(provider): GitHub's per-person report for a day exists only once the UTC day is over, so asking for the running day always comes back incomplete; Anthropic reports it as it fills.
const FINISHED_DAYS_ONLY: ReadonlySet<string> = new Set(['github'])
export const reportsFinishedDaysOnly = (reconcileProvider: string): boolean => FINISHED_DAYS_ONLY.has(reconcileProvider)
