import { BUDGET_TOOL_KEYS, type BudgetToolKey } from '#shared/schemas/ai-budget'
import { fmtPct, fmtUsd } from '../../composables/useFormat'
import { AI_BUDGET_VIEWS, type AiBudgetView } from '#shared/alerts/budget-links'
import type { AiBudgetAudienceKind } from '#shared/auth/report-visibility'
import type { BudgetStatus, FigureClass } from '#shared/ai-budget/types'
import type { ChargeGap } from '#shared/usage/charge-gap'
import { codexLowerBoundPct, codexLowerBoundUsd } from '#shared/usage/openai-surface'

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
  openai: 'var(--lane-openai)',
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

// why(provider): a tool with no bill is waiting for one unless no chargeable organisation is connected; then the copy says there is nothing to wait for, in the capability's words.
export const NOT_BILLED_CELL = 'Not billed'
export const noBillCell = (notChargeable: string | null | undefined): string => (notChargeable ? NOT_BILLED_CELL : 'No bill yet')

export function noForecastText(reason: string | null, settledDays: number, notChargeable?: string | null): string {
  if (reason === 'fewer-than-14-settled-days') {
    return `No forecast yet: needs ${MIN_SETTLED_DAYS} settled days (${settledDays} so far).`
  }
  if (reason === 'no-settled-days-in-window') return 'No forecast yet: no settled days this year.'
  if (reason === 'year-not-started') return 'No forecast: this year has not started.'
  if (reason === 'no-bill') return notChargeable ? `No forecast. ${notChargeable}` : 'No forecast yet: no bill received for this year.'
  return 'No forecast yet.'
}

export function monthName(key: string): string {
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${names[Number(key.slice(5, 7)) - 1] ?? key} ${key.slice(0, 4)}`
}

export function codexUsdText(usd: number | null, unpriced: boolean): string {
  if (usd === null) return 'Unknown'
  if (!unpriced) return fmtUsd(usd)
  const floor = codexLowerBoundUsd(usd)
  return floor === 0 ? 'Unknown' : `at least ${fmtUsd(floor)}`
}

// why(invariant): billed spend in whole dollars: Unknown when OpenAI priced none of it, "at least" and rounded down when it priced only part. One that may also fall is "(incomplete)".
export function spendText(usd: number | null | undefined, incomplete?: ChargeGap | boolean): string {
  if (!incomplete) return fmtUsd(usd, { whole: true })
  if (incomplete === 'may-fall' && usd != null) return `${fmtUsd(usd, { whole: true })} (incomplete)`
  if (usd === null || usd === undefined || usd < 1) return codexUsdText(usd ?? null, true)
  return `at least ${fmtUsd(Math.floor(usd), { whole: true })}`
}

export function lowerBoundPctText(usd: number, budgetUsd: number): string {
  return codexLowerBoundUsd(usd) === 0 ? 'Unknown share' : `at least ${fmtPct(codexLowerBoundPct(usd, budgetUsd) / 100)}`
}

export function toolAmountText(entry: { usd: string; unpriced?: boolean }): string {
  return entry.unpriced ? codexUsdText(Number(entry.usd), true) : fmtUsd(entry.usd)
}

// why(invariant): a row whose tool split holds unpriced usage states its total as the Codex card does, a floored lower bound or Unknown, never a firm figure such as $0.00.
export function splitHasUnpriced(split: readonly { unpriced?: boolean }[]): boolean {
  return split.some((t) => t.unpriced === true)
}

// why(invariant): a figure already rounded to the cent cannot be floored back to a lower bound ($0.089 arrives as 0.09), so an unpriced row states the floored total its own tool split adds up to when one is given.
export function rowAmountText(usd: string | number, split: readonly { unpriced?: boolean }[], lowerBoundUsd?: string | null): string {
  if (!splitHasUnpriced(split)) return fmtUsd(usd)
  return codexUsdText(Number(lowerBoundUsd ?? usd), true)
}
