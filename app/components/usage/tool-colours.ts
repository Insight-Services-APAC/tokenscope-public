import type { AiToolClass } from '#shared/usage/me-ai-budget'

export const TOOL_LANE_COLOUR: Record<AiToolClass, string> = {
  codex: 'var(--lane-openai)',
  claude: 'var(--lane-claude)',
  'github-copilot': 'var(--lane-copilot)',
  'm365-copilot': 'var(--lane-m365)',
  other: 'var(--lane-claude-other)',
}
