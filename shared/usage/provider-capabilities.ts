import { sql, type SQL } from 'drizzle-orm'
import { CLAUDE_CODE_TOOL, NON_CODE_CLAUDE_TOOLS } from './surface'
import { COPILOT_AGENT_TOOL, COPILOT_APP_TOOL, COPILOT_CLI_TOOL } from './github-surface'
import { M365_COPILOT_TOOL } from './microsoft-surface'
import { CODEX_TOOL } from './openai-surface'
import { laneListSql } from './vendor'
import { EXPOSURE_PROVIDER_FAMILY, type ProviderFamily } from './provider-family'
export { providerOfFamily } from './provider-family'

export type SourceKey =
  | 'claude-code'
  | 'claude-other'
  | 'copilot-interactive'
  | 'copilot-code-review'
  | 'copilot-coding-agent'
  | 'codex'
  | 'm365-copilot'

export type MoneyGrain = 'session' | 'person-day' | 'enterprise-day' | 'month'
// why(provider): what the money bought, told from the tool and surface alone, never from a person's activity tag.
export type WorkKind = 'coding' | 'review' | 'agents' | 'knowledge'
export type ModelMoney = 'yes' | 'no' | 'when-billed'
export type TokenGrain = 'per-model' | 'day-total' | 'none'
export type SessionCost = 'measured' | 'credits-per-request' | 'none'
export type Chargeable = 'never' | 'per-org-mode' | 'always'
export type { ProviderFamily }
export type CopilotOrgMode = 'pool-utilisation' | 'chargeback'

export interface CapabilityCopy {
  dayGrainRemainder: string | null
  sessionCostNote: string | null
  notChargeable: string | null
  unbandedNote?: string | null
}

export interface ProviderCapability {
  key: SourceKey
  label: string
  work: WorkKind
  family: ProviderFamily
  tools: readonly string[]
  surface: string | null
  moneyGrain: MoneyGrain
  modelMoney: ModelMoney
  surfaces: readonly string[]
  tokens: TokenGrain
  sessionCost: SessionCost
  taggable: boolean
  defaultActivity: string | null
  chargeable: Chargeable
  copy: CapabilityCopy
}

const NO_COPY: CapabilityCopy = { dayGrainRemainder: null, sessionCostNote: null, notChargeable: null }

// why(provider): the wording is the existing gap copy (shared/reports/model-attribution.ts), kept here so a card reads it from the source it describes.
const COPILOT_COPY: CapabilityCopy = {
  dayGrainRemainder:
    "TokenScope has only the day's total for this money, from the usage report it reads for the day; GitHub billing was not read for it.",
  sessionCostNote:
    'GitHub bills credits per request and prices the person-day, so a session that carried no credits is priced at the day, not on its own.',
  notChargeable: 'No chargeable Copilot organisation is connected, so there is no billed Copilot amount.',
}

export const PROVIDER_CAPABILITIES: Readonly<Record<SourceKey, ProviderCapability>> = {
  // why(provider): telemetry api_request events carry cost, model and tokens per request (docs/development/claude-code-telemetry-contract.md); billed through the Anthropic API org (billed-classes.ts: non-GitHub, non-Microsoft is metered).
  'claude-code': {
    key: 'claude-code',
    label: 'Claude Code',
    work: 'coding',
    family: 'claude',
    tools: [CLAUDE_CODE_TOOL],
    surface: null,
    moneyGrain: 'session',
    modelMoney: 'yes',
    surfaces: [],
    tokens: 'per-model',
    sessionCost: 'measured',
    taggable: true,
    defaultActivity: null,
    chargeable: 'always',
    copy: NO_COPY,
  },
  // why(provider): arm 3 of the complete-usage view (0258): non-Code tools are provider usage only, model NULL with reason surface-remainder, never taggable (surface.ts INGEST_ONLY_USAGE_TOOLS).
  'claude-other': {
    key: 'claude-other',
    label: 'Claude (chat, Cowork, Office, Chrome, Design, Slack)',
    work: 'knowledge',
    family: 'claude',
    tools: NON_CODE_CLAUDE_TOOLS,
    surface: null,
    moneyGrain: 'person-day',
    modelMoney: 'no',
    surfaces: [],
    tokens: 'day-total',
    sessionCost: 'none',
    taggable: false,
    defaultActivity: null,
    chargeable: 'always',
    copy: { ...NO_COPY, dayGrainRemainder: 'Provider cost reported without a model for this surface.' },
  },
  // why(provider): GitHub billing items (copilot-model-money.ts) price each model per surface on a billed day; the metrics report is day grain with no model (model-attribution.ts provider-day-grain); mode comes from the org (billed-classes.ts isChargeableRow).
  'copilot-interactive': {
    key: 'copilot-interactive',
    label: 'Copilot CLI / IDE',
    work: 'coding',
    family: 'copilot',
    tools: [COPILOT_CLI_TOOL, COPILOT_APP_TOOL],
    surface: 'interactive',
    moneyGrain: 'person-day',
    modelMoney: 'when-billed',
    surfaces: ['interactive'],
    tokens: 'per-model',
    sessionCost: 'credits-per-request',
    taggable: true,
    defaultActivity: null,
    chargeable: 'per-org-mode',
    copy: COPILOT_COPY,
  },
  // why(provider): a code-review row of the rest-of-day table carries no session (spendBySurface); design §5 sets the default activity.
  'copilot-code-review': {
    key: 'copilot-code-review',
    label: 'Copilot code review',
    work: 'review',
    family: 'copilot',
    tools: [COPILOT_CLI_TOOL],
    surface: 'code-review',
    moneyGrain: 'person-day',
    modelMoney: 'when-billed',
    surfaces: ['code-review'],
    tokens: 'per-model',
    sessionCost: 'none',
    taggable: false,
    defaultActivity: 'review',
    chargeable: 'per-org-mode',
    copy: COPILOT_COPY,
  },
  // why(provider): copilot-agent is its own lane tool (github-surface.ts), a taggable unaccounted row on its own surface (0243), never OTel-joined.
  'copilot-coding-agent': {
    key: 'copilot-coding-agent',
    label: 'Copilot coding agent',
    work: 'agents',
    family: 'copilot',
    tools: [COPILOT_AGENT_TOOL],
    surface: 'coding-agent',
    moneyGrain: 'person-day',
    modelMoney: 'when-billed',
    surfaces: ['coding-agent'],
    tokens: 'per-model',
    sessionCost: 'none',
    taggable: true,
    defaultActivity: null,
    chargeable: 'per-org-mode',
    copy: COPILOT_COPY,
  },
  // why(provider): codex threads give a model per thread, priced from the rate card (openai-surface.ts, codex-pricing.ts); not a billed lane (billed-classes.ts BilledProvider has no OpenAI).
  codex: {
    key: 'codex',
    label: 'OpenAI Codex',
    work: 'coding',
    family: 'codex',
    tools: [CODEX_TOOL],
    surface: null,
    moneyGrain: 'session',
    modelMoney: 'yes',
    surfaces: [],
    tokens: 'per-model',
    sessionCost: 'measured',
    taggable: true,
    defaultActivity: null,
    chargeable: 'never',
    copy: {
      ...NO_COPY,
      notChargeable: 'OpenAI Codex usage is estimated from the rate card; no provider bill is read for it.',
      unbandedNote: 'Usage on several models at once, and usage with no price yet, is not placed in a tier.',
    },
  },
  // why(provider): m365 credits are per person and month, priced when a credit price exists (microsoft-surface.ts M365Disclosure); billed class is indicative or company-line, never chargeable (billed-classes.ts MICROSOFT_ONLY_CLASSES).
  'm365-copilot': {
    key: 'm365-copilot',
    label: 'Microsoft 365 Copilot',
    work: 'knowledge',
    family: 'm365',
    tools: [M365_COPILOT_TOOL],
    surface: null,
    moneyGrain: 'month',
    modelMoney: 'no',
    surfaces: [],
    tokens: 'none',
    sessionCost: 'none',
    taggable: false,
    defaultActivity: null,
    chargeable: 'never',
    copy: { ...NO_COPY, notChargeable: 'Microsoft 365 Copilot is shown as an indicative amount and is not charged back.' },
  },
}

export const SOURCE_KEYS = Object.keys(PROVIDER_CAPABILITIES) as SourceKey[]

export function capabilityOf(key: SourceKey): ProviderCapability {
  return PROVIDER_CAPABILITIES[key]
}

export function sourcesOfTool(tool: string | null, surface?: string | null): SourceKey[] {
  if (!tool) return []
  const candidates = SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].tools.includes(tool))
  if (surface == null || candidates.length <= 1) return candidates
  const exact = candidates.filter((k) => PROVIDER_CAPABILITIES[k].surface === surface)
  return exact.length > 0 ? exact : candidates
}

// why(invariant): a tool the table does not know, or a tool with several surfaces and none given, has no kind of work; it is shown as not split, never guessed.
export function workKindOf(tool: string | null, surface?: string | null): WorkKind | null {
  const kinds = new Set(sourcesOfTool(tool, surface).map((k) => PROVIDER_CAPABILITIES[k].work))
  return kinds.size === 1 ? [...kinds][0]! : null
}

export function isChargeableIn(key: SourceKey, mode: CopilotOrgMode | null): boolean {
  const c = PROVIDER_CAPABILITIES[key].chargeable
  if (c === 'always') return true
  if (c === 'never') return false
  return mode === 'chargeback'
}

const unique = (xs: readonly string[]): string[] => [...new Set(xs)]

export const toolsOfFamily = (family: ProviderFamily): string[] =>
  unique(SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].family === family).flatMap((k) => PROVIDER_CAPABILITIES[k].tools))

export const PROVIDER_DAY_GRAIN_TOOLS: readonly string[] = unique([
  ...SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].family === 'copilot' || PROVIDER_CAPABILITIES[k].family === 'm365')
    .flatMap((k) => PROVIDER_CAPABILITIES[k].tools)
    .filter((t) => t !== COPILOT_APP_TOOL),
])

export const INGEST_ONLY_TOOLS: readonly string[] = unique(PROVIDER_CAPABILITIES['claude-other'].tools)

export const providerDayGrainToolsSql = (): SQL => laneListSql(PROVIDER_DAY_GRAIN_TOOLS)
export const ingestOnlyToolsSql = (): SQL => laneListSql(INGEST_ONLY_TOOLS)
export const toolsSql = (key: SourceKey): SQL => sql`${laneListSql(PROVIDER_CAPABILITIES[key].tools)}`

const sourcesOf = (family: ProviderFamily): ProviderCapability[] =>
  SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].family === family).map((k) => PROVIDER_CAPABILITIES[k])

export const exposureFamilyOf = (provider: string): ProviderFamily | null => EXPOSURE_PROVIDER_FAMILY[provider] ?? null

// why(invariant): an arm is always drawn for a provider that can be billed, so a missing adapter is stated; an indicative provider appears only when it has rows.
export const KNOWN_EXPOSURE_PROVIDERS: readonly string[] = Object.keys(EXPOSURE_PROVIDER_FAMILY).filter((p) =>
  sourcesOf(EXPOSURE_PROVIDER_FAMILY[p]!).some((c) => c.chargeable !== 'never'),
)

export const isIndicativeProvider = (provider: string): boolean => {
  const family = exposureFamilyOf(provider)
  return family !== null && sourcesOf(family).every((c) => c.chargeable === 'never')
}

// why(provider): a provider that bills credits per request counts use in interactions; the rest count tokens.
export function exposureUnit(provider: string): 'tokens' | 'interactions' {
  const family = exposureFamilyOf(provider)
  return family !== null && sourcesOf(family).some((c) => c.sessionCost === 'credits-per-request') ? 'interactions' : 'tokens'
}

// why(provider): money by model (`yes`) is banded; money by model only on a billed day (`when-billed`) is banded when the window holds a model-priced row; never (`no`) is reported whole.
export function exposureKind(provider: string, hasModelMoney: boolean): 'cost-and-tokens' | 'mix-only' {
  const family = exposureFamilyOf(provider)
  if (family === null) return 'cost-and-tokens'
  const m = sourcesOf(family).map((c) => c.modelMoney)
  if (m.includes('yes')) return 'cost-and-tokens'
  return m.includes('when-billed') && hasModelMoney ? 'cost-and-tokens' : 'mix-only'
}

// why(provider): the reason a money row has no model follows from what the provider can report: day grain where billing prices a model, unmodelled cost where it does not.
export function modelGapReasonOf(provider: string): 'provider-day-grain' | 'unmodelled-provider-cost' {
  const family = exposureFamilyOf(provider)
  return family !== null && sourcesOf(family).some((c) => c.modelMoney === 'when-billed') ? 'provider-day-grain' : 'unmodelled-provider-cost'
}

export const exposureSourcesOf = (provider: string): SourceKey[] => {
  const family = exposureFamilyOf(provider)
  return family === null ? [] : SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].family === family).sort()
}

// why(provider): only Anthropic reports a context window; GitHub's fact rows carry the Copilot surface in that column.
export function exposureContextWindow(provider: string): 'banded' | 'unbanded' | 'none' {
  const family = exposureFamilyOf(provider)
  if (family === 'claude') return 'banded'
  return family === 'copilot' ? 'none' : 'unbanded'
}

export function exposureNote(provider: string, what: { dayGrain: boolean; unplaced: boolean }): string | null {
  const family = exposureFamilyOf(provider)
  if (family === null) return null
  const copy = sourcesOf(family).map((c) => c.copy)
  if (what.dayGrain) return copy.map((c) => c.dayGrainRemainder).find((c): c is string => !!c) ?? null
  if (what.unplaced) return copy.map((c) => c.unbandedNote).find((c): c is string => !!c) ?? null
  return null
}

export const exposureToolsSql = (provider: string): SQL => laneListSql(exposureSourcesOf(provider).flatMap((k) => PROVIDER_CAPABILITIES[k].tools))
