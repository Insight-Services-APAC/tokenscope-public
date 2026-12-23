import type { AiToolClass } from './me-ai-budget'

export interface ByToolAmount {
  usd: string
  // why(invariant): present only when some of the amount's usage has no price; it is the floor the page may state as "at least".
  at_least_usd?: string
  // why(invariant): priced, and less than the cent `usd` can state, so it is not read as free.
  under_cent?: true
  credits?: number
  unpriced_credits?: number
}

export interface ByToolModel extends ByToolAmount {
  key: string
  label: string
  gap_reason: string | null
}

// why(invariant): sessions and projects are telemetry's own; a day only the provider reported carries neither.
export interface ByToolDay extends ByToolAmount {
  day: string
  partial?: true
  // why(invariant): on every day of a tool with some usage unpriced, so a sum of its days is rounded down once, from exact amounts.
  exact_usd?: string
  sessions?: number
  projects?: string[]
}

export interface ByToolRow extends ByToolAmount {
  tool: AiToolClass
  active_days: number
}

export interface ByTool {
  total_usd: string
  tools: ByToolRow[]
}

export interface ClaudeEngagement {
  sessions: number
  active_days: number
  web_searches: number | null
  web_searches_note?: string | null
  surfaces: { tool: string; usd: string }[]
}

export interface CopilotEngagement {
  interactions: number | null
  locKept: number | null
  locSuggested: number | null
  locDeleted: number | null
  locSuggestedToDelete: number | null
  keptPct: number | null
  generationActivity: number | null
  acceptanceActivity: number | null
  languages: { language: string; sharePct: number }[] | null
  models: { model: string; sharePct: number }[] | null
  harnesses: { harness: string; sharePct: number }[] | null
  ideActivityExcluded: boolean
  surfaces?:
    | { mode: 'money'; items: { surface: string; label: string; usd: string }[] }
    | { mode: 'labels'; items: { surface: string; label: string }[] }
    | null
}

export interface ContextResidencyDetail {
  window: { from: string; to: string }
  segments: { band: string; costUsd: number }[]
  remainder: { costUsd: number; reason: string; label: string } | null
  totalUsd: number | null
  detailNote?: string | null
}

// why(perf): what one tool's opened row shows, read only when the person opens it (GET /api/v1/me/usage/tool).
export interface ToolDetail extends ByToolRow {
  sessions: number | null
  median_usd: number | null
  models: ByToolModel[]
  days: ByToolDay[]
  claude?: ClaudeEngagement
  context_residency?: ContextResidencyDetail
  copilot?: CopilotEngagement | null
}

// why(perf): the models behind each tool of a project, read once when the first tool row is opened (GET /api/v1/me/projects/{code}/tool-models and its reports twin).
export interface ProjectToolModels {
  from: string
  to: string
  tools: { tool: AiToolClass; models: ByToolModel[] }[]
}
