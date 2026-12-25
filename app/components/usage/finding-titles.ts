import { modelDisplay } from '#shared/format/model-display'
import type { Finding } from '#shared/schemas/usage'

type Evidence = Finding['evidence']
export interface FindingWords {
  title: string
  detail: string
}

const percent = (v: unknown) => `${Math.round(Number(v) * 100)}%`
const whole = (v: unknown) => Math.round(Number(v))
const millions = (v: unknown) => `${whole(Number(v) / 1_000_000)}M`

// why(invariant): the server's headlines speak to "you" for mails and the assistant; this page speaks as the person, one title and one line per finding.
export const FINDING_WORDS: Record<string, (e: Evidence) => FindingWords> = {
  'cache-hit-starvation': (e) => ({ title: `Only ${percent(e.cache_hit_ratio)} of my prompts came from cache`, detail: 'Long prompts pay full price for what the model has already read' }),
  'cache-write-churn': (e) => ({ title: 'I cache far more than I read back', detail: `${millions(e.cache_write_tokens)} tokens written, ${millions(e.cache_read_tokens)} read. A new session for each job helps` }),
  'frontier-overreliance': (e) => ({ title: `${percent(e.frontier_share)} of my spend is on the biggest models`, detail: 'A mid-size model often does routine work for much less' }),
  'model-concentration': (e) => ({
    title: `${modelDisplay(String(e.top_model)).label} did ${percent(e.top_share)} of my work${Number(e.distinct_models) > 1 ? `, across ${e.distinct_models} models` : ''}`,
    detail: 'Different tasks suit different models',
  }),
  'aux-overhead': (e) => ({ title: `${percent(e.aux_share)} of my tokens are the tool's own overhead`, detail: 'Title writing and the like, not my conversations' }),
  'tool-surface-bloat': () => ({ title: 'My sessions load a lot of tools', detail: 'Every tool is sent again with each request' }),
  'context-saturation': (e) => ({ title: `My sessions fill up to ${whole(e.max_ctx_pct)}% of the window`, detail: 'Clearing or compacting before it is full costs less' }),
  'turn-churn': (e) => ({ title: `My turns average ${whole(e.avg_turn_count)} steps`, detail: 'A clearer ask gets there in fewer' }),
  'thinking-on-routine-work': (e) => ({ title: `${percent(e.output_share)} of my spend is the model's own output`, detail: 'Try extended thinking off for routine edits' }),
  'subagents-on-frontier': (e) => ({ title: 'Helper agents mostly use the biggest models', detail: `${percent(e.frontier_share)} of their spend. Rarely needed to search and read` }),
}

export const findingWords = (f: Finding): FindingWords => FINDING_WORDS[f.id]?.(f.evidence) ?? { title: f.headline, detail: '' }
