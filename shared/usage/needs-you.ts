// why(invariant): a check that failed is not a check that found nothing, so it is sent as its own answer and the figures stay "at least".
export type AttributionStallNote = { since: string } | { readFailed: true }

export type SourceState = 'loading' | 'failed' | 'ok'

export interface NeedsYouSources {
  inbox: { state: SourceState; unread: number }
  // why(invariant): `asked` is null while the server has not answered the allowance question; the browser never works it out.
  ask: { state: SourceState; asked: boolean | null; overNothingToDo?: boolean }
  tools: { state: SourceState; stopped: number }
  figures: { state: SourceState; late: boolean; incomplete: boolean }
  flags: { state: SourceState; open: number }
}

export interface NeedsYou {
  count: number
  phrase: string | null
}

export function needsYou(s: NeedsYouSources): NeedsYou {
  const count = s.inbox.unread + (s.ask.asked === true ? 1 : 0) + s.tools.stopped + s.flags.open
  const loaded = [s.inbox, s.ask, s.tools, s.figures, s.flags].every((x) => x.state === 'ok')
  if (!loaded) return { count, phrase: null }
  if (count > 0) return { count, phrase: count === 1 ? 'One thing needs you.' : `${count} things need you.` }
  if (s.ask.asked === null || s.ask.overNothingToDo || s.figures.late || s.figures.incomplete) return { count, phrase: null }
  return { count, phrase: 'Nothing needs you.' }
}

export function sourceState(status: string, hasError: boolean): SourceState {
  if (hasError || status === 'error') return 'failed'
  return status === 'success' ? 'ok' : 'loading'
}

const INCOMPLETE_PRICING: ReadonlySet<string> = new Set(['partial-estimate', 'rate-unavailable', 'partial-reported'])

interface AtLeast { at_least_usd?: string }

export function figuresIncomplete(u: {
  codex?: { pricing?: string }
  codex_provider?: { cost_usd: string | null }
  buckets?: readonly AtLeast[]
  unallocated?: AtLeast
  where_it_went?: { untagged_at_least_usd?: string; rows: readonly { mine_at_least_usd?: string }[] }
} | null | undefined): boolean {
  if (!u) return false
  // why(invariant): a row marked "at least" makes its total one too, so the page never adds a floor up to a firm amount.
  if (u.unallocated?.at_least_usd !== undefined || u.buckets?.some((b) => b.at_least_usd !== undefined)) return true
  const w = u.where_it_went
  if (w && (w.untagged_at_least_usd !== undefined || w.rows.some((r) => r.mine_at_least_usd !== undefined))) return true
  return INCOMPLETE_PRICING.has(u.codex?.pricing ?? '') || (u.codex_provider !== undefined && u.codex_provider.cost_usd === null)
}

interface CopilotCoverage { applicable: boolean; connected: number; denominator: number | null; readFailed?: boolean }

// why(invariant): the one rule behind the "Copilot usage may be incomplete" badge, "at least" and "Nothing needs you" on Home and My usage; coverage that was not read is not complete coverage.
// why(provider): the server says who has Copilot usage of their own, so nobody else is told theirs may be missing.
export function copilotMayBeMissing(u: { own_copilot_usage?: boolean; coverage?: CopilotCoverage | null } | null | undefined): boolean {
  if (u?.own_copilot_usage !== true) return false
  const c = u.coverage
  return !c || c.readFailed === true || (c.applicable && (c.denominator == null || c.connected < c.denominator))
}
