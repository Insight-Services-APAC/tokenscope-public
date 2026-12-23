
import { deviceToolName } from '../schemas/device-name'
import { COPILOT_SURFACES, COPILOT_SURFACE_LABELS, type CopilotSurface } from './copilot-surface'
import { GITHUB_USAGE_TOOLS } from './github-surface'

export const BUDGET_LINE_BASES = [
  'person-tag',
  'repo-claim',
  'repo-binding',
  'launch',
  'own-tag',
  'default',
  'default-project',
  'earlier',
  'other',
] as const
export type BudgetLineBasis = (typeof BUDGET_LINE_BASES)[number]

export const BUDGET_LINE_SOURCES = ['session-telemetry', 'provider-reconciled', 'provider-day'] as const
export type BudgetLineSource = (typeof BUDGET_LINE_SOURCES)[number]

export interface BudgetLineActivity {
  activity: string | null
  cost_usd: string
  // why(invariant): to six decimals, for a subtotal over unpriced usage: a floor over amounts already rounded to the cent could pass what is known.
  exact_usd: string
  // why(invariant): true when some of the usage had no price, so cost_usd is a floor; with 0.00 the cost is unknown.
  unpriced: boolean
}

export interface BudgetLineBasisPart {
  basis: BudgetLineBasis
  cost_usd: string
}

export interface BudgetSpendLine {
  kind: 'session' | 'source-day'
  session_id: string | null
  key: string
  teammate_id?: string
  display_name?: string
  tool: string
  tool_label: string
  source: BudgetLineSource
  source_label: string
  first_at: string | null
  last_at: string | null
  day: string | null
  surface: string | null
  surface_label: string | null
  cost_usd: string
  // why(invariant): true when some of the line's usage had no price, so cost_usd is a floor; with 0.00 the cost is unknown.
  unpriced: boolean
  // why(invariant): true when the whole line is priced and its amount is stated as 0.00 though it cost something, so it is not read as free.
  under_cent: boolean
  exact_usd: string
  tokens: number
  lifetime_cost_usd: string
  lifetime_unpriced: boolean
  activities: BudgetLineActivity[]
  bases: BudgetLineBasisPart[]
  how: string
}

export interface BudgetSpendLinesResponse {
  project: { id: string; code: string; display_name: string }
  window: { from: string; to: string; is_month: boolean; month: string | null }
  lines: BudgetSpendLine[]
  more: boolean
  limit: number
  total_usd: string
  // why(invariant): true when any line in the window, listed or not, has usage with no price, so total_usd is a floor.
  total_unpriced: boolean
  listed_usd: string
  viewer: 'manager' | 'self'
}

export const BUDGET_LINES_LIMIT = 500

const BASIS_WORDS: Record<BudgetLineBasis, { manager: string; self: string }> = {
  'person-tag': { manager: 'Tagged by the person', self: 'You tagged it' },
  'repo-claim': { manager: "The repository's .tokenscope file", self: "The repository's .tokenscope file" },
  'repo-binding': { manager: 'The repository is bound to this budget', self: 'The repository is bound to this budget' },
  launch: { manager: 'The project code the session started with', self: 'The project code the session started with' },
  'own-tag': { manager: 'Placed by the person (a tag, their repository or their session choice)', self: 'You placed it (a tag, your repository or your session choice)' },
  'default-project': { manager: "The person's default for Copilot days with no repository", self: 'Your default for Copilot days with no repository' },
  default: { manager: "The person's default budget", self: 'Your default budget' },
  earlier: { manager: 'Placed before TokenScope kept the reason', self: 'Placed before TokenScope kept the reason' },
  other: { manager: 'Placed automatically', self: 'Placed automatically' },
}

export function budgetLineBasisLabel(basis: BudgetLineBasis, viewer: 'manager' | 'self'): string {
  return BASIS_WORDS[basis][viewer]
}

const SOURCE_WORDS: Record<BudgetLineSource, string> = {
  'session-telemetry': 'Session',
  'provider-reconciled': "The provider's usage report (no session)",
  'provider-day': 'A provider-reported day (no session)',
}

export function budgetLineSourceLabel(source: BudgetLineSource): string {
  return SOURCE_WORDS[source]
}

export function budgetLineSourceOf(usageProvenance: string): BudgetLineSource {
  if (usageProvenance === 'otel-emitted') return 'session-telemetry'
  if (usageProvenance === 'api-reconciled') return 'provider-reconciled'
  return 'provider-day'
}

export const budgetLineToolLabel = deviceToolName

export function budgetLineSurfaceLabel(surface: string | null | undefined): string | null {
  if (!surface) return null
  return (COPILOT_SURFACES as readonly string[]).includes(surface) ? COPILOT_SURFACE_LABELS[surface as CopilotSurface] : surface
}

export const isGithubBillingTool = (tool: string): boolean => GITHUB_USAGE_TOOLS.includes(tool)

export function budgetLineHow(
  l: { kind: 'session' | 'source-day'; tool: string; surface_label: string | null; basis: BudgetLineBasis; source: BudgetLineSource; mixed?: boolean },
  viewer: 'manager' | 'self',
  who: string | null,
): string {
  const placed = (l.mixed ? 'Mostly: ' : '') + budgetLineBasisLabel(l.basis, viewer)
  if (l.kind === 'session') return placed
  if (isGithubBillingTool(l.tool)) {
    const seat = viewer === 'self' ? 'your seat' : `${who ?? 'the person'}'s seat`
    return `GitHub's usage report for ${seat} (gross)${l.surface_label ? `, ${l.surface_label}` : ''}. ${placed}`
  }
  return `${budgetLineSourceLabel(l.source)}. ${placed}`
}
