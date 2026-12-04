export const AI_BUDGET_REPORTING_SCOPE = 'ai-budget'

export const AI_BUDGET_VIEWS = ['overview', 'by-tool', 'by-unit'] as const
export type AiBudgetView = (typeof AI_BUDGET_VIEWS)[number]

export function aiBudgetHref(view: AiBudgetView, params: { tool?: string; unit?: string } = {}): string {
  const q = new URLSearchParams({ scope: AI_BUDGET_REPORTING_SCOPE, view })
  if (params.tool) q.set('tool', params.tool)
  if (params.unit) q.set('unit', params.unit)
  return `/reporting?${q.toString()}`
}
