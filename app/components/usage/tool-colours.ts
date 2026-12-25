import { aiToolClassOf, type AiToolClass } from '#shared/usage/me-ai-budget'

export const TOOL_LANE_COLOUR: Record<AiToolClass, string> = {
  codex: 'var(--tool-codex)',
  claude: 'var(--tool-claude)',
  'github-copilot': 'var(--tool-copilot)',
  'm365-copilot': 'var(--tool-m365)',
  other: 'var(--tool-other)',
}

const isToolClass = (key: string): key is AiToolClass => Object.hasOwn(TOOL_LANE_COLOUR, key)

// why(provider): takes a tool class or a stored tool id; one nobody has given a colour reads as "other".
export const toolColour = (key: string): string => TOOL_LANE_COLOUR[isToolClass(key) ? key : aiToolClassOf(key)]
