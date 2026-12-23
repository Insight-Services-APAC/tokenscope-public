import type { AiToolClass } from './me-ai-budget'

export type AllowanceStep = 'copilot-default' | 'default-project' | 'ask-assignment' | 'bind-repo' | 'ask-to-be-added' | 'tag-items'

export interface AllowanceAsk {
  // why(invariant): a UTC month, YYYY-MM.
  month: string
  allowance_usd: string
  // why(invariant): everything on no project on every tool; answering an item never changes it.
  total_usd: string
  // why(invariant): the part of the total that still needs an answer.
  open_usd: string
  // why(invariant): open_usd over allowance_usd in whole cents and at least one step would help; false when the allowance is 0.
  asked: boolean
  // why(invariant): open spend only, largest first.
  tools: { tool: AiToolClass; open_usd: string }[]
  // why(invariant): in the order to ask them; empty when not asked.
  steps: AllowanceStep[]
}
