import { sql, type SQL } from 'drizzle-orm'
import { CLAUDE_CODE_TOOL, CLAUDE_FAMILY_TOOLS, NON_CODE_CLAUDE_TOOLS } from './surface'
import {
  COPILOT_AGENT_TOOL,
  COPILOT_APP_TOOL,
  COPILOT_CLI_TOOL,
  GITHUB_ALL_CHARGEBACK_LANES,
} from './github-surface'
import { M365_COPILOT_TOOL } from './microsoft-surface'
import { CODEX_TOOL, OPENAI_BILL_PRODUCTS } from './openai-surface'
import { laneListSql } from './vendor'
import type { ConnectClient, ConnectGuideKind } from '../connect'
import type { PracticeHabit } from '../finops/practice'
import { AI_TOOL_LABEL, aiToolClassOf, type AiToolClass } from './me-ai-budget'
import { EXPOSURE_PROVIDER_FAMILY, type PracticeSource, type ProviderFamily } from './provider-family'
export { providerOfFamily, TOOL_ROW_RULES } from './provider-family'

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

// why(provider): how the public price file (server/rate-refresh/source.ts) names this source's models; the first group of modelId is the id a rate line carries.
export interface PriceFileEntry {
  provider: string
  modelId: RegExp
  // why(provider): the file may list Copilot models with no price, so only a source whose usage is priced from its lines must be in a whole file.
  required: boolean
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
  priceFile: PriceFileEntry | null
  // why(provider): a rollup row of these tools says itself how many tokens had no price, so $0 on it can be the accepted price.
  countsUnpricedTokens?: true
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
    priceFile: { provider: 'anthropic', modelId: /^(claude-[a-z0-9.-]{1,100})$/, required: true },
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
    priceFile: null,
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
    priceFile: { provider: 'github_copilot', modelId: /^github_copilot\/([a-z0-9][a-z0-9.-]{0,100})$/, required: false },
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
    priceFile: null,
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
    priceFile: null,
    copy: COPILOT_COPY,
  },
  // why(provider): codex threads give a model per thread, priced from the rate card (openai-surface.ts, codex-pricing.ts). The usage is never charged; OpenAI's bill is a separate read (BILL_PROVIDERS).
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
    priceFile: { provider: 'openai', modelId: /^((?:gpt-|codex|o\d)[a-z0-9.-]{0,100})$/, required: true },
    countsUnpricedTokens: true,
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
    priceFile: null,
    copy: { ...NO_COPY, notChargeable: 'Microsoft 365 Copilot is shown as an indicative amount and is not charged back.' },
  },
}

const CLAUDE_REQUESTS = { source: 'Claude Code request telemetry' }
const COPILOT_REQUESTS = { source: 'Copilot CLI usage records' }
const CODEX_THREADS = { source: 'Codex telemetry' }

export type HabitData = { source: string } | { missing: string }
type PracticeData = Readonly<Record<PracticeHabit, HabitData> & { 'cache-hit-rate': { source: string } }>

// why(provider): `missing` says what TokenScope does not record. "Not given by this tool" is written only where the tool's documentation or a real sample proves it; no gap here has that proof.
export const PRACTICE_DATA: Readonly<Record<PracticeSource, PracticeData>> = {
  'claude-code': {
    'model-routing': CLAUDE_REQUESTS,
    'subagent-model': CLAUDE_REQUESTS,
    'context-full': { missing: 'TokenScope does not read how full the context window is in Claude Code.' },
    'cache-churn': CLAUDE_REQUESTS,
    'cache-reuse': CLAUDE_REQUESTS,
    'output-heavy': CLAUDE_REQUESTS,
    'tool-surface': { missing: 'TokenScope does not read how many MCP servers or tools Claude Code loads.' },
    'long-tasks': { missing: 'TokenScope does not read how many turns a Claude Code task takes.' },
    'cache-hit-rate': CLAUDE_REQUESTS,
  },
  'copilot-interactive': {
    'model-routing': COPILOT_REQUESTS,
    'subagent-model': { missing: "TokenScope records a Copilot subagent's requests as the person's own, so it cannot tell them apart." },
    'context-full': COPILOT_REQUESTS,
    'cache-churn': COPILOT_REQUESTS,
    'cache-reuse': COPILOT_REQUESTS,
    'output-heavy': { missing: 'Copilot credits are recorded for a whole request, so TokenScope cannot tell what the output cost.' },
    'tool-surface': COPILOT_REQUESTS,
    'long-tasks': COPILOT_REQUESTS,
    'cache-hit-rate': COPILOT_REQUESTS,
  },
  codex: {
    'model-routing': CODEX_THREADS,
    'subagent-model': { missing: 'TokenScope does not record which Codex threads a subagent ran.' },
    'context-full': { missing: 'TokenScope does not read how full the context window is in Codex.' },
    'cache-churn': { missing: 'TokenScope has no count of what Codex writes to cache.' },
    'cache-reuse': CODEX_THREADS,
    'output-heavy': { missing: 'TokenScope does not split the cost of a Codex thread into input and output.' },
    'tool-surface': { missing: 'TokenScope does not read how many MCP servers or tools Codex loads.' },
    'long-tasks': { missing: 'TokenScope does not read how many turns a Codex task takes.' },
    'cache-hit-rate': CODEX_THREADS,
  },
}

// why(provider): Copilot's inputTokens is the call's whole prompt, cache reads and cache writes included (GitHub's Copilot SDK, assistant.usage); every other tool sends fresh input.
export const WHOLE_PROMPT_INPUT_TOOL = COPILOT_CLI_TOOL
// why(provider): a usage row with no tool was stored before tools were named, when Claude Code was the only one.
export const UNNAMED_TOOL = CLAUDE_CODE_TOOL

export const SOURCE_KEYS = Object.keys(PROVIDER_CAPABILITIES) as SourceKey[]

export function capabilityOf(key: SourceKey): ProviderCapability {
  return PROVIDER_CAPABILITIES[key]
}

export const toolsCountingUnpricedTokens = (): readonly string[] =>
  SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].countsUnpricedTokens).flatMap((k) => PROVIDER_CAPABILITIES[k].tools)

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

// why(provider): a tool class has places inside it when more than one tool or surface is counted under it.
export const hasPlaces = (kind: AiToolClass): boolean => {
  const places = SOURCE_KEYS.flatMap((k) => PROVIDER_CAPABILITIES[k].tools.filter((t) => aiToolClassOf(t) === kind).map((t) => `${t}:${PROVIDER_CAPABILITIES[k].surface ?? ''}`))
  return new Set(places).size > 1
}

export const toolsOfFamily = (family: ProviderFamily): string[] =>
  unique(SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].family === family).flatMap((k) => PROVIDER_CAPABILITIES[k].tools))

// why(provider): the families a person can hold a licence for, each with the tool class its usage is shown under; Microsoft 365 is never charged, so it has none.
export const LICENSED_TOOL_CLASS = {
  claude: aiToolClassOf(toolsOfFamily('claude')[0]!),
  copilot: aiToolClassOf(toolsOfFamily('copilot')[0]!),
  codex: aiToolClassOf(toolsOfFamily('codex')[0]!),
} as const

// why(provider): the tools a person may declare a personal plan for: Claude's and ChatGPT's (Codex), which a person can buy for themselves.
export const PERSONAL_PLAN_TOOLS: readonly string[] = unique([...CLAUDE_FAMILY_TOOLS, ...toolsOfFamily('codex')])

// why(invariant): usage is told apart by the table's own tools, never as "everything else". A Claude surface the table does not know is stored as claude-other (mapProductToTool), which it lists, so its usage still counts.
export const usageOfFamily = (family: ProviderFamily, column: SQL): SQL => sql`${column} IN (${laneListSql(toolsOfFamily(family))})`

export const PROVIDER_DAY_GRAIN_TOOLS: readonly string[] = unique([
  ...SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].family === 'copilot' || PROVIDER_CAPABILITIES[k].family === 'm365')
    .flatMap((k) => PROVIDER_CAPABILITIES[k].tools)
    .filter((t) => t !== COPILOT_APP_TOOL),
])

export const INGEST_ONLY_TOOLS: readonly string[] = unique(PROVIDER_CAPABILITIES['claude-other'].tools)

export const providerDayGrainToolsSql = (): SQL => laneListSql(PROVIDER_DAY_GRAIN_TOOLS)
export const ingestOnlyToolsSql = (): SQL => laneListSql(INGEST_ONLY_TOOLS)
export const toolsSql = (key: SourceKey): SQL => sql`${laneListSql(PROVIDER_CAPABILITIES[key].tools)}`

// why(provider): only a tool priced from the rate card can have tokens with no price yet; a row of any other tool with tokens and no dollars is a real zero.
export const rateCardToolsSql = (): SQL => laneListSql(PROVIDER_CAPABILITIES.codex.tools)
// why(provider): a tool measured in credits an admin sets a price for has no dollars until that price exists.
export const isCreditPriced = (source: SourceKey): boolean => source === 'm365-copilot'

export const creditPricedToolsSql = (): SQL => laneListSql(PROVIDER_CAPABILITIES['m365-copilot'].tools)

// why(provider): a session of these tools can hold no price of its own (GitHub priced the day, or the model has no rate), so a session at $0 is unknown, not free.
export const sessionPriceMayBeMissingSql = (): SQL =>
  laneListSql([...SOURCE_KEYS.filter((k) => PROVIDER_CAPABILITIES[k].sessionCost === 'credits-per-request').flatMap((k) => PROVIDER_CAPABILITIES[k].tools), ...PROVIDER_CAPABILITIES.codex.tools])

// why(provider): these tools are priced per request from a rate card, so one session can hold requests with a price and requests without.
export const sessionPriceMayBePartial = (tool: string): boolean => (PROVIDER_CAPABILITIES.codex.tools as readonly string[]).includes(tool)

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

export type BillProvider = 'anthropic' | 'github' | 'microsoft' | 'openai'

// why(provider): who sends each bill; a product is the tool key a bill line carries. unpricedLines: the provider can leave a line without a price, so its incomplete amount is a floor or unknown; another provider's incomplete bill is one still settling. invoice: false when what TokenScope reads is priced usage and not the invoice, so its amounts are called priced, never invoiced.
export const BILL_PROVIDERS: Readonly<Record<BillProvider, { label: string; products: readonly string[]; unpricedLines: boolean; invoice: boolean }>> = {
  anthropic: { label: 'Anthropic', products: [CLAUDE_CODE_TOOL, ...NON_CODE_CLAUDE_TOOLS], unpricedLines: false, invoice: true },
  github: { label: 'GitHub', products: GITHUB_ALL_CHARGEBACK_LANES, unpricedLines: false, invoice: true },
  microsoft: { label: 'Microsoft', products: [M365_COPILOT_TOOL], unpricedLines: false, invoice: true },
  openai: { label: 'OpenAI', products: OPENAI_BILL_PRODUCTS, unpricedLines: true, invoice: false },
}

export const OPENAI_BILL_PROVIDER = 'openai' as const satisfies BillProvider

// why(invariant): a bill row whose product no provider lists ('other', or a Claude surface added later) came from the per-person Anthropic bill, the only source of such rows.
export const UNLISTED_BILL_PROVIDER: BillProvider = 'anthropic'

export const BILL_PROVIDER_KEYS = Object.keys(BILL_PROVIDERS) as BillProvider[]

// why(invariant): null for a product no bill is known to carry, so a caller decides what an unknown product is instead of it becoming a provider by default.
export const billProviderOfProduct = (product: string): BillProvider | null =>
  BILL_PROVIDER_KEYS.find((p) => BILL_PROVIDERS[p].products.includes(product)) ?? null

export const billProviderOfRow = (product: string): BillProvider => billProviderOfProduct(product) ?? UNLISTED_BILL_PROVIDER

export function billProviderCaseSql(column: SQL): SQL {
  const listed = BILL_PROVIDER_KEYS.filter((p) => p !== UNLISTED_BILL_PROVIDER)
  // bounded-by: BILL_PROVIDERS
  const whens = sql.join(listed.map((p) => sql`WHEN ${column} IN (${laneListSql(BILL_PROVIDERS[p].products)}) THEN ${p}::text`), sql` `)
  return sql`CASE ${whens} ELSE ${UNLISTED_BILL_PROVIDER}::text END`
}

export const exposureToolsSql = (provider: string): SQL => laneListSql(exposureSourcesOf(provider).flatMap((k) => PROVIDER_CAPABILITIES[k].tools))

// why(provider): Claude Code's money comes from the person's own device, so a late Anthropic report leaves only part of Claude's figures behind; every Copilot figure waits for GitHub's report.
export function providerFeedName(provider: string): { name: string; part?: true } | null {
  const family = exposureFamilyOf(provider)
  if (family === null) return null
  return {
    name: AI_TOOL_LABEL[aiToolClassOf(toolsOfFamily(family)[0]!)],
    ...(sourcesOf(family).some((c) => c.moneyGrain === 'session') ? { part: true as const } : {}),
  }
}

export type ToolDetailKind = 'context-bands' | 'engagement'

// why(provider): beyond its amount, models and sessions, only Anthropic reports context-window bands and web searches, and only GitHub reports suggestions, languages and surfaces.
export const TOOL_DETAIL_KIND: Readonly<Record<AiToolClass, ToolDetailKind | null>> = {
  claude: 'context-bands',
  'github-copilot': 'engagement',
  'm365-copilot': null,
  codex: null,
  other: null,
}

export interface ConnectTool {
  label: string
  // why(provider): the stored tool ids a device of this client sends, so a device is matched to its button.
  tools: readonly string[]
  guides: ReadonlyArray<{ kind: ConnectGuideKind; label: string }>
}

// why(provider): one row per client a person can connect themselves; a new client is a compile error here until it has one.
export const CONNECT_TOOLS: Readonly<Record<ConnectClient, ConnectTool>> = {
  'claude-code': {
    label: 'Claude',
    tools: PROVIDER_CAPABILITIES['claude-code'].tools,
    guides: [
      { kind: 'claude-cli', label: 'Connect Claude Code CLI' },
      { kind: 'claude-desktop', label: 'Connect Claude Desktop' },
    ],
  },
  'copilot-cli': { label: 'Copilot', tools: PROVIDER_CAPABILITIES['copilot-interactive'].tools, guides: [{ kind: 'copilot-cli', label: 'Connect Copilot' }] },
  codex: { label: 'Codex', tools: PROVIDER_CAPABILITIES.codex.tools, guides: [{ kind: 'codex', label: 'Connect Codex' }] },
}
