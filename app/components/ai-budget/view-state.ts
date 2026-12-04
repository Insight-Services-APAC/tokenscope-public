import { BUDGET_TOOL_KEYS, type BudgetToolKey } from '#shared/schemas/ai-budget'
import { AI_BUDGET_VIEWS, type AiBudgetView } from '#shared/alerts/budget-links'
import type { AiBudgetAudienceKind } from '#shared/auth/report-visibility'
import type { BudgetStatus, FigureClass } from '#shared/ai-budget/types'

export interface AiBudgetSelection {
  view: AiBudgetView
  tool: BudgetToolKey | null
  unit: string | null
  period: 'month' | 'year'
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function first(v: unknown): string | undefined {
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined
  return typeof v === 'string' ? v : undefined
}

export function viewsFor(audience: AiBudgetAudienceKind): AiBudgetView[] {
  return audience === 'owner' ? ['by-unit'] : [...AI_BUDGET_VIEWS]
}

// why(rbac): a Business Unit owner is clamped to By Business Unit whatever the address says; the server refuses the other views for them as well.
export function resolveSelection(query: Record<string, unknown>, audience: AiBudgetAudienceKind): AiBudgetSelection {
  const rawView = first(query.view)
  const asked = (AI_BUDGET_VIEWS as readonly string[]).includes(rawView ?? '') ? (rawView as AiBudgetView) : 'overview'
  const view = viewsFor(audience).includes(asked) ? asked : (viewsFor(audience)[0] as AiBudgetView)
  const rawTool = first(query.tool)
  const tool = (BUDGET_TOOL_KEYS as readonly string[]).includes(rawTool ?? '') ? (rawTool as BudgetToolKey) : null
  const rawUnit = first(query.unit)
  const unit = rawUnit && UUID_RE.test(rawUnit) ? rawUnit : null
  return {
    view,
    tool: view === 'by-unit' ? null : tool,
    unit: view === 'by-unit' ? unit : null,
    period: first(query.period) === 'year' ? 'year' : 'month',
  }
}

export const VIEW_LABEL: Record<AiBudgetView, string> = {
  overview: 'Overview',
  'by-tool': 'By tool',
  'by-unit': 'By Business Unit',
}

export const TOOL_COLOUR: Record<BudgetToolKey, string> = {
  anthropic: 'var(--lane-claude)',
  github: 'var(--lane-copilot)',
  microsoft: 'var(--lane-m365)',
}

export const STATUS_WORD: Record<BudgetStatus, string> = {
  'on-track': 'On track',
  over: 'Over',
  incomplete: 'Incomplete',
  'no-budget': 'No budget',
  'no-forecast': 'No forecast yet',
}

export const STATUS_MARK: Record<BudgetStatus, string> = {
  'on-track': '✓',
  over: '▲',
  incomplete: '…',
  'no-budget': '–',
  'no-forecast': '–',
}

export const CLASS_LABEL: Record<FigureClass, string> = {
  'billed-homed': 'billed, homed to the unit',
  pooled: 'pooled',
  chargeback: 'chargeback',
  indicative: 'indicative',
}

export const MIN_SETTLED_DAYS = 14

export function noForecastText(reason: string | null, settledDays: number): string {
  if (reason === 'fewer-than-14-settled-days') {
    return `No forecast yet: needs ${MIN_SETTLED_DAYS} settled days (${settledDays} so far).`
  }
  if (reason === 'no-settled-days-in-window') return 'No forecast yet: no settled days this year.'
  if (reason === 'year-not-started') return 'No forecast: this year has not started.'
  if (reason === 'no-bill') return 'No forecast yet: no bill received for this year.'
  return 'No forecast yet.'
}

export function monthName(key: string): string {
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${names[Number(key.slice(5, 7)) - 1] ?? key} ${key.slice(0, 4)}`
}
