import type { ProviderSurfaceAdapter } from './lanes'

import { CODEX_LABEL, CODEX_TOOL, OPENAI_BILL_LABELS } from './openai-surface'

export const CLAUDE_CODE_TOOL = 'claude-code'

export const CLAUDE_OTHER_TOOL = 'claude-other'

// why(provider): claude_in_slack and claude-in-slack are both the Slack surface, one lane.
const PRODUCT_TO_TOOL: Readonly<Record<string, string>> = {
  claude_code: CLAUDE_CODE_TOOL,
  chat: 'claude-ai',
  cowork: 'claude-cowork',
  office_agent: 'claude-office',
  claude_in_chrome: 'claude-chrome',
  claude_design: 'claude-design',
  'claude-in-slack': 'claude-slack',
  claude_in_slack: 'claude-slack',
}

export function mapProductToTool(product: string | null | undefined): string {
  if (!product) return CLAUDE_OTHER_TOOL
  return PRODUCT_TO_TOOL[product] ?? CLAUDE_OTHER_TOOL
}

export function isKnownProduct(product: string | null | undefined): boolean {
  return Boolean(product && PRODUCT_TO_TOOL[product])
}

export const NON_CODE_CLAUDE_TOOLS = [
  'claude-ai',
  'claude-cowork',
  'claude-office',
  'claude-chrome',
  'claude-design',
  'claude-slack',
  CLAUDE_OTHER_TOOL,
] as const

export type NonCodeClaudeTool = (typeof NON_CODE_CLAUDE_TOOLS)[number]

export const CLAUDE_FAMILY_TOOLS: readonly string[] = [CLAUDE_CODE_TOOL, ...NON_CODE_CLAUDE_TOOLS]

export const INGEST_ONLY_USAGE_TOOLS: readonly string[] = [...NON_CODE_CLAUDE_TOOLS]

export function isNonCodeClaudeTool(tool: string | null | undefined): tool is NonCodeClaudeTool {
  return Boolean(tool && (NON_CODE_CLAUDE_TOOLS as readonly string[]).includes(tool))
}

export const CLAUDE_TOOL_LABELS: Readonly<Record<string, string>> = {
  [CLAUDE_CODE_TOOL]: 'Claude Code',
  'claude-ai': 'Claude Chat',
  'claude-cowork': 'Claude Cowork',
  'claude-office': 'Claude Office Agents',
  'claude-chrome': 'Claude in Chrome',
  'claude-design': 'Claude Design',
  'claude-slack': 'Claude in Slack',
  [CLAUDE_OTHER_TOOL]: 'Claude (other)',
}

export function toolLabel(tool: string): string {
  if (tool === CODEX_TOOL) return CODEX_LABEL
  return CLAUDE_TOOL_LABELS[tool] ?? OPENAI_BILL_LABELS[tool] ?? tool
}

export const claudeSurfaceAdapter = {
  provider: 'anthropic',
  lanes: [
    { id: 'claude', label: 'Claude Code', tools: [CLAUDE_CODE_TOOL] },
    ...NON_CODE_CLAUDE_TOOLS.map((t) => ({ id: t, label: CLAUDE_TOOL_LABELS[t] ?? t, tools: [t] as const })),
  ],
} as const satisfies ProviderSurfaceAdapter
