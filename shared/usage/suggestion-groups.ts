import type { ProjectSuggestion, SuggestionsResponse, WorklistDay, WorklistSession } from '../schemas/worklist'

export interface SuggestionGroup {
  project: ProjectSuggestion
  sessions: string[]
  unaccounted: string[]
}

export interface SuggestionLookup {
  session: (s: Pick<WorklistSession, 'instance_id'>) => ProjectSuggestion | null
  day: (d: Pick<WorklistDay, 'tool'>) => ProjectSuggestion | null
}

// why(invariant): Home's worklist and the assistant tools match a session to its device's suggestion and a provider day to its tool's, through this one function, so both accept exactly the same items.
export function suggestionLookup(suggestions: SuggestionsResponse | null | undefined): SuggestionLookup {
  const byDevice = new Map((suggestions?.devices ?? []).map((d) => [d.instance_id, d as ProjectSuggestion]))
  const byTool = new Map((suggestions?.tool_days ?? []).map((d) => [d.tool, d as ProjectSuggestion]))
  return {
    session: (s) => (s.instance_id ? (byDevice.get(s.instance_id) ?? null) : null),
    day: (d) => byTool.get(d.tool) ?? null,
  }
}

export function groupSuggested(
  lookup: SuggestionLookup,
  sessions: readonly Pick<WorklistSession, 'session_id' | 'instance_id'>[],
  days: readonly Pick<WorklistDay, 'id' | 'tool'>[],
): SuggestionGroup[] {
  const groups = new Map<string, SuggestionGroup>()
  const of = (p: ProjectSuggestion) => {
    const g = groups.get(p.project_id) ?? { project: p, sessions: [], unaccounted: [] }
    groups.set(p.project_id, g)
    return g
  }
  for (const s of sessions) {
    const p = lookup.session(s)
    if (p) of(p).sessions.push(s.session_id)
  }
  for (const d of days) {
    const p = lookup.day(d)
    if (p) of(p).unaccounted.push(d.id)
  }
  return [...groups.values()].sort((a, b) => a.project.project_code.localeCompare(b.project.project_code, 'en'))
}
