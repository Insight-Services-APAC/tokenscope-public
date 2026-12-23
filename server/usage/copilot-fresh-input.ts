import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { WHOLE_PROMPT_INPUT_TOOL } from '../../shared/usage/provider-capabilities'
import type { UsageRecord } from '../azure/reader'
import { CACHE_READS_ARM_MINUTES } from './cache-reads-handoff'
import { requestRollupRebuild } from './rollup-rebuild'

type Db = PostgresJsDatabase<typeof schema>

// why(provider): the count as the tool sent it stays on the row under this key, which also marks the row as converted (WHOLE_PROMPT_INPUT_TOOL says why it needs converting).
export const REPORTED_INPUT_KEY = 'input_tokens_reported'

export type FreshInputRecord = UsageRecord & { reportedInputTokens?: number }

const callOf = (r: UsageRecord) => [r.tsEvent, r.sourceRunId ?? '', r.claudeSessionId ?? '', r.model].join('\0')

// why(invariant): an input smaller than its cache tokens cannot be the whole prompt, so it is left as it was sent; the conversion of stored rows below follows the same rules.
// why(invariant): an input row that comes to 0 is kept, because it carries the call's credits; dropped, the money would move to the output row and read as output spend.
// why(invariant): a call the log holds twice is counted once, by the larger count of each cache lane, so a repeat never takes the cache off twice.
export function withFreshCopilotInput(usage: readonly UsageRecord[]): FreshInputRecord[] {
  const cached = new Map<string, { read: number; write: number }>()
  for (const r of usage) {
    if (r.tokenType !== 'cache-read' && r.tokenType !== 'cache-write') continue
    const c = cached.get(callOf(r)) ?? { read: 0, write: 0 }
    if (r.tokenType === 'cache-read') c.read = Math.max(c.read, r.tokens)
    else c.write = Math.max(c.write, r.tokens)
    cached.set(callOf(r), c)
  }
  return usage.map((r) => {
    if (r.tokenType !== 'input') return r
    const c = cached.get(callOf(r))
    const cache = c ? c.read + c.write : 0
    return { ...r, tokens: r.tokens < cache ? r.tokens : r.tokens - cache, reportedInputTokens: r.tokens }
  })
}

export const EVERY_DAY = '0001-01-01'
export const COPILOT_INPUT_HANDOFF_KEY = 'copilot-fresh-input'
// why(perf): the run that converts a stretch also has the aggregate rollup recompute it, so a stretch stays a week long.
export const COPILOT_INPUT_DAYS_PER_RUN = 7

export interface DayStretch {
  from: string
  before: string
}

export interface CopilotInputStep {
  state: 'armed' | 'convert' | 'done'
  recompute: DayStretch | null
}

// why(invariant): converts the Copilot rows stored before this version, newest days first and one bounded stretch a run. It waits until the previous revision's workers have drained (as cache-reads-handoff.ts), so no unconverted row is written behind it.
// why(perf): ts_recorded is left alone. The aggregate rollup recomputes every day stamped in the last two days on each run, so stamping would have it redo the whole converted history every 15 minutes; it is handed the one stretch instead, and the usage rollup is asked for the same days.
// why(invariant): the stretch is saved with the conversion and handed out again until finishCopilotInputStretch, so a rollup run that fails leaves no day with old totals. Only a row without the mark is touched, so a repeated run changes nothing. To undo it, set tokens back to the mark and have both rollups rebuild those days. After a rollback to an older version, delete this key so the rows that version wrote are converted too.
export async function advanceCopilotInputHandoff(db: Db): Promise<CopilotInputStep> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${COPILOT_INPUT_HANDOFF_KEY}))`)
    const [row] = [
      ...(await tx.execute<{ value: string; age_minutes: number }>(sql`
        SELECT value, (EXTRACT(EPOCH FROM (now() - updated_at)) / 60)::float8 AS age_minutes
          FROM kv_store WHERE mount = 'usage-rollup' AND key = ${COPILOT_INPUT_HANDOFF_KEY}`)),
    ]
    const save = async (v: string) => {
      await tx.execute(sql`
        INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${COPILOT_INPUT_HANDOFF_KEY}, ${v})
        ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`)
    }

    if (!row) {
      await save('armed')
      return { state: 'armed', recompute: null }
    }
    if (row.value === 'done') return { state: 'done', recompute: null }
    if (row.value === 'armed' && row.age_minutes < CACHE_READS_ARM_MINUTES) return { state: 'armed', recompute: null }
    const waiting = stretchOf(row.value)
    if (waiting) return { state: 'convert', recompute: waiting }

    // why(invariant): days whose raw rows may already be archived are left alone, as their totals could not be worked out again.
    const floorDays = process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS ? Number(process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS) : NaN
    const floor = Number.isFinite(floorDays) ? sql`usage_today() - ${floorDays}::int + 1` : sql`NULL::date`
    const until = row.value.startsWith('convert:') ? sql`${row.value.slice('convert:'.length)}::date` : sql`usage_today() + 2`
    // why(invariant): the first day comes from the rows still to convert, not from a rollup, which can be empty or start later than they do.
    const [span] = [
      ...(await tx.execute<{ first: string | null; from_day: string; to_day: string; last: boolean }>(sql`
        SELECT f.first::text AS first, GREATEST(f.first, u.until - ${COPILOT_INPUT_DAYS_PER_RUN}::int)::text AS from_day,
               u.until::text AS to_day, u.until - ${COPILOT_INPUT_DAYS_PER_RUN}::int <= f.first AS last
          FROM (SELECT CASE WHEN m.day IS NOT NULL THEN GREATEST(m.day, ${floor}) END AS first
                  FROM (SELECT (MIN(ts_event) AT TIME ZONE 'UTC')::date AS day FROM attribution_record
                         WHERE tool = ${WHOLE_PROMPT_INPUT_TOOL} AND token_type = 'input' AND (metadata -> ${REPORTED_INPUT_KEY}::text) IS NULL) m) f,
               (SELECT (${until})::date AS until) u`)),
    ]
    if (!span?.first || span.to_day <= span.first) {
      await save('done')
      return { state: 'done', recompute: null }
    }

    const [changed] = [
      ...(await tx.execute<{ first_day: string | null; last_day: string | null; people: string[] | null }>(sql`
        WITH call AS (
          SELECT ar.id, ar.ts_event, ar.tokens, ar.teammate_id,
                 (SELECT COALESCE(MAX(c.tokens) FILTER (WHERE c.token_type = 'cache-read'), 0)
                       + COALESCE(MAX(c.tokens) FILTER (WHERE c.token_type = 'cache-write'), 0) FROM attribution_record c
                   WHERE COALESCE(c.emitted_instance_id, c.instance_id) = COALESCE(ar.emitted_instance_id, ar.instance_id)
                     AND COALESCE(c.claude_session_id, '') = COALESCE(ar.claude_session_id, '')
                     AND c.ts_event = ar.ts_event AND c.model = ar.model
                     AND COALESCE(c.source_run_id, '') = COALESCE(ar.source_run_id, '')
                     AND c.token_type IN ('cache-read', 'cache-write')) AS cached
            FROM attribution_record ar
           WHERE ar.tool = ${WHOLE_PROMPT_INPUT_TOOL} AND ar.token_type = 'input'
             AND ar.ts_event >= (${span.from_day}::timestamp AT TIME ZONE 'UTC')
             AND ar.ts_event < (${span.to_day}::timestamp AT TIME ZONE 'UTC')
             AND (ar.metadata -> ${REPORTED_INPUT_KEY}::text) IS NULL
        ), converted AS (
          UPDATE attribution_record ar
             SET tokens = CASE WHEN call.tokens < call.cached THEN call.tokens ELSE call.tokens - call.cached END,
                 metadata = COALESCE(ar.metadata, '{}'::jsonb) || jsonb_build_object(${REPORTED_INPUT_KEY}::text, call.tokens)
            FROM call
           WHERE ar.id = call.id AND ar.ts_event = call.ts_event
          RETURNING (ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.teammate_id
        )
        SELECT MIN(day)::text AS first_day, MAX(day)::text AS last_day, ARRAY_AGG(DISTINCT teammate_id::text) AS people FROM converted`)),
    ]
    const next = span.last ? 'done' : `convert:${span.from_day}`
    if (!changed?.first_day || !changed.last_day) {
      await save(next)
      return { state: span.last ? 'done' : 'convert', recompute: null }
    }
    await requestRollupRebuild(tx, {
      dedupeKey: COPILOT_INPUT_HANDOFF_KEY,
      people: changed.people ?? [],
      firstDay: changed.first_day,
      lastDay: changed.last_day,
      tool: WHOLE_PROMPT_INPUT_TOOL,
      reason: 'Copilot input without its cache tokens',
    })
    const stretch = { from: span.from_day, before: span.to_day }
    await save(`rollup:${stretch.from}:${stretch.before}:${next}`)
    return { state: 'convert', recompute: stretch }
  })
}

// why(invariant): the first day from which every stored Copilot count and its totals are fresh input, or null while none is known to be; a stretch counts only once its totals are worked out again. Days behind LEDGER_ROLLUP_FREEZE_FLOOR_DAYS stay as they were.
export async function copilotInputCorrectFrom(db: Db): Promise<string | null> {
  const [row] = [
    ...(await db.execute<{ value: string }>(sql`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = ${COPILOT_INPUT_HANDOFF_KEY}`)),
  ]
  if (!row || row.value === 'armed') return null
  if (row.value === 'done') return EVERY_DAY
  return stretchOf(row.value)?.before ?? row.value.slice('convert:'.length)
}

function stretchOf(value: string): DayStretch | null {
  const [step, from, before] = value.split(':')
  return step === 'rollup' && from && before ? { from, before } : null
}

export async function finishCopilotInputStretch(db: Db, recomputed: DayStretch): Promise<void> {
  const held = `rollup:${recomputed.from}:${recomputed.before}:`
  await db.execute(sql`
    UPDATE kv_store SET value = substr(value, ${held.length + 1}::int), updated_at = now()
     WHERE mount = 'usage-rollup' AND key = ${COPILOT_INPUT_HANDOFF_KEY} AND starts_with(value, ${held})`)
}
