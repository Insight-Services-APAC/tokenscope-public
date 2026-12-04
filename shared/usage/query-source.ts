// why(provider): Claude Code never sends `main`; it sends internal tokens such as repl_main_thread and agent:custom.

export type QuerySourceClass = 'main' | 'aux' | 'unknown'

export const MAIN_EXACT: ReadonlySet<string> = new Set(['main', 'sdk', 'hook_agent'])

// why(provider): repl_main_thread carries an output-style suffix when one is active, so it is matched by prefix.
export const MAIN_PREFIXES: readonly string[] = ['repl_main_thread', 'agent:']

const NULLISH_TEXT: ReadonlySet<string> = new Set(['null', 'undefined'])

export function classifyQuerySource(raw: string | null | undefined): QuerySourceClass {
  if (raw == null) return 'unknown'
  const value = raw.trim().toLowerCase()
  if (!value || NULLISH_TEXT.has(value)) return 'unknown'
  if (MAIN_EXACT.has(value)) return 'main'
  for (const prefix of MAIN_PREFIXES) if (value.startsWith(prefix)) return 'main'
  return 'aux'
}

export const OTHER_BACKGROUND_LABEL = 'Other background work'

// why(provider): the harness sends code tokens; each maps to plain words and a token nobody mapped must still read as words.
const EXACT_LABELS: Readonly<Record<string, string>> = {
  main: 'Your conversation',
  sdk: 'Your conversation',
  away_summary: 'Summary while you were away',
  prompt_suggestion: 'Prompt suggestions',
  hook_agent: 'Hooks',
  hook_prompt: 'Hooks',
  side_question: 'Side questions',
  web_search_tool: 'Web search and fetch',
  web_fetch_apply: 'Web search and fetch',
}

export function querySourceLabel(raw: string | null | undefined): string {
  const cls = classifyQuerySource(raw)
  if (cls === 'unknown') return 'Unknown'
  const value = (raw as string).trim().toLowerCase()
  const exact = EXACT_LABELS[value]
  if (exact) return exact
  if (value.startsWith('repl_main_thread')) return 'Your conversation'
  if (value.startsWith('agent:')) return 'Subagents'
  if (value.startsWith('compact')) return 'Compacting the conversation'
  return OTHER_BACKGROUND_LABEL
}
