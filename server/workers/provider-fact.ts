/*
 * provider-fact — the one shape every provider adapter normalises INTO, and the
 * one statement that writes it.
 *
 * `provider_usage_fact` is the NORMALISED layer
 * (docs/design/reporting-consolidation/04-prototype-delta.md §2): one table,
 * `provider text NOT NULL` as its discriminator (mig `0118:44-45`, no CHECK
 * restricting the value), every provider landing through its own adapter. A
 * provider is added by writing an adapter — a derive function that returns
 * {@link DerivedFacts} — and never by touching reporting.
 *
 * This module exists so that claim is structural rather than aspirational: the
 * grain key, the accumulator contract and the upsert live here, once, and every
 * arm shares them. Two arms with two hand-written upserts would be two chances
 * to drift from mig 0118's unique index.
 *
 * The arms:
 *   - `provider-transform.ts`         — Anthropic, from `actual_spend.raw_payload`
 *   - `provider-transform-github.ts`  — GitHub Copilot, from `reconciliation_record.raw`
 */
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import {
  teammateDimensionSnapshotSql,
  DIMENSION_SOURCE_INGEST_SNAPSHOT,
} from '../reconciliation/dimension-snapshot'

export type Db = PostgresJsDatabase<typeof schema>

/** `provider_usage_fact.provider` values. The column has no CHECK — this union
 *  is the TypeScript-side statement of the same set (mig 0118:44-45). */
export type FactProvider = 'anthropic' | 'github'

/**
 * One derived fact row, accumulated by grain key before any write.
 *
 * AGGREGATION IS NOT OPTIONAL. `ON CONFLICT DO UPDATE` assigns EXCLUDED values,
 * so two source rows landing on one grain key would let the second CLOBBER the
 * first rather than sum with it — the same defect the poller's ING-4 aggregate
 * exists to prevent (analytics-poller.ts:296-299). It is reachable on BOTH arms:
 * on the Anthropic arm the usage report groups by `product` and several products
 * map to one tool lane; on the GitHub arm one reconciliation ledger row can
 * carry several merged logins' records (engine.ts:166), and one model appears
 * under several features within a single record.
 */
export interface FactRow {
  source: string
  provider: FactProvider
  providerOrgId: string | null
  providerEnterpriseId: string | null
  teammateId: string | null
  actorRef: string | null
  date: string
  tool: string
  model: string | null
  costType: string | null
  /**
   * Anthropic's context-window band, verbatim from the wire ('0-200k' /
   * '200k+' today — the vocabulary is the provider's to extend, mig 0127).
   * A GRAIN dimension, not a measure: it is part of {@link grainKey} and the
   * unique index. NULL = the capture predates collection (un-banded history)
   * or the provider carries no such dimension (every GitHub row).
   */
  contextWindow: string | null
  currency: string
  costUsd: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheCreationTokens: number | null
  requests: number | null
  /**
   * Anthropic's `server_tool_use.web_search_requests` (mig 0122). Rides the
   * TOKEN row alongside `requests`; NULL on every GitHub row, and NULL — not 0 —
   * when the provider did not carry the field.
   */
  webSearchRequests: number | null
}

/**
 * What every arm returns. Pure of any write, so a throw anywhere inside a derive
 * aborts before a single row is touched — which is what lets the orchestrator
 * evaluate its prune guard BEFORE publishing anything (see
 * provider-transform.ts's module header).
 */
export interface DerivedFacts {
  facts: Map<string, FactRow>
  /** Source-ledger rows read (`actual_spend` rows / `reconciliation_record` rows). */
  sourceRowsRead: number
  /** Provider payload rows considered inside those source rows. */
  providerRowsConsidered: number
  /** Payload rows that bound no teammate — CARRIED, never dropped. */
  unresolvedActorRows: number
  /** Payload rows an identity could in principle have been resolved for; the
   *  denominator of the prune guard's ratio. */
  identityEligibleRows: number
}

export function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0
}

/*
 * The grain key, matching the unique-index expression (mig 0118, extended by
 * mig 0127 with the context_window member) exactly.
 *
 * The separator is written as an ESCAPE, never as a literal NUL byte in the
 * source (the defect fixed by commit d040a35). It must be a character no
 * dimension can contain — a printable separator would let a tool named 'a:b'
 * collide with a tool 'a' and a model 'b'.
 */
export function grainKey(f: FactRow): string {
  const identity = f.teammateId ?? `actor:${(f.actorRef ?? '').toLowerCase()}`
  // contextWindow is a grain member since mig 0127 — this list must match the
  // index expression exactly or in-run dedup silently diverges from at-rest
  // dedup (two bands would merge here and land as one mislabelled row there).
  return [
    f.source,
    identity,
    f.date,
    f.tool,
    f.model ?? '',
    f.costType ?? '',
    f.contextWindow ?? '',
  ].join('\u0000')
}

export function blankFact(
  base: Omit<
    FactRow,
    | 'costUsd'
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheCreationTokens'
    | 'requests'
    | 'webSearchRequests'
  >,
): FactRow {
  return {
    ...base,
    costUsd: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    requests: null,
    webSearchRequests: null,
  }
}

/**
 * Accumulate one fact into the map under its grain key, merging when the key is
 * already present. `merge` receives the row that will be stored — the existing
 * one on a collision, the new one otherwise — so a caller writes its measure
 * addition once and it is correct either way.
 */
export function accumulate(facts: Map<string, FactRow>, f: FactRow, merge: (into: FactRow) => void): void {
  const key = grainKey(f)
  const existing = facts.get(key)
  if (existing) {
    merge(existing)
    return
  }
  merge(f)
  facts.set(key, f)
}

/*
 * Exported and shared by every arm, deliberately, and for the same reason
 * `upsertActualSpend` is: the ON CONFLICT clause's OMISSIONS are the invariant.
 * Re-implementing this statement per arm — or in a test — would duplicate the
 * very SQL whose behaviour is under test, so the seam is here. A second arm with
 * its own INSERT could keep passing while it re-homed every row.
 *
 * SET-BASED: up to PROVIDER_FACT_UPSERT_BATCH facts per statement, unpacked
 * from ONE jsonb parameter by `jsonb_to_recordset` (docs/design/
 * scaling-to-1000-users.md Phase 1 item 1). It replaced one statement per fact,
 * ~30k of them per hourly run, which held provider-transform near its 200 s
 * dispatch budget. `upsertProviderUsageFact` is the same statement over a
 * one-row set, so there is still one definition of it.
 *
 * A multi-row `ON CONFLICT DO UPDATE` errors when two rows of one statement
 * share a key ("cannot affect row a second time"). Callers pass facts already
 * deduplicated by {@link grainKey} — what {@link accumulate} produces — which
 * is one more reason grainKey must match the index expression below exactly.
 *
 * Each chunk is its own statement and this function opens no transaction:
 * atomic publication is the caller's (provider-transform holds one per source).
 */
export const PROVIDER_FACT_UPSERT_BATCH = 1000

/**
 * Returns how many rows were actually written: inserted, or changed. A fact
 * that is already stored as asserted is not rewritten (see the guard on the
 * statement).
 *
 */
export async function upsertProviderUsageFacts(db: Db, facts: readonly FactRow[]): Promise<number> {
  let written = 0
  for (let i = 0; i < facts.length; i += PROVIDER_FACT_UPSERT_BATCH) {
    written += await upsertChunk(db, facts.slice(i, i + PROVIDER_FACT_UPSERT_BATCH))
  }
  return written
}

export async function upsertProviderUsageFact(db: Db, f: FactRow): Promise<void> {
  await upsertProviderUsageFacts(db, [f])
}

/*
 * Measures travel as the TEXT the single-row statement bound and are cast in
 * SQL, so stored values are identical to it: cost is `toFixed(6)` (never a JSON
 * float), and a bigint is the number's own string.
 */
const bigintText = (n: number | null): string | null => (n === null ? null : String(n))

const PROVIDER_ARCHIVE_FLOOR = sql`COALESCE(
  (SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date)`

async function upsertChunk(db: Db, chunk: readonly FactRow[]): Promise<number> {
  const records = JSON.stringify(
    chunk.map((f) => ({
      source: f.source,
      provider: f.provider,
      provider_org_id: f.providerOrgId,
      provider_enterprise_id: f.providerEnterpriseId,
      teammate_id: f.teammateId,
      actor_ref: f.actorRef,
      date: f.date,
      tool: f.tool,
      model: f.model,
      cost_type: f.costType,
      context_window: f.contextWindow,
      cost_usd: f.costUsd === null ? null : f.costUsd.toFixed(6),
      currency: f.currency,
      input_tokens: bigintText(f.inputTokens),
      output_tokens: bigintText(f.outputTokens),
      cache_read_tokens: bigintText(f.cacheReadTokens),
      cache_creation_tokens: bigintText(f.cacheCreationTokens),
      requests: bigintText(f.requests),
      web_search_requests: bigintText(f.webSearchRequests),
    })),
  )
  /*
   * The homing subqueries resolve the teammate's CURRENT placement. With a NULL
   * teammate they yield NULL naturally (`WHERE t.id = NULL` matches nothing), so
   * an unresolved row homes nowhere — which is the design's requirement, not an
   * accident of SQL. Never guess a placement for an identity we have not
   * resolved.
   */
  const dims = teammateDimensionSnapshotSql(sql`v.teammate_id`)
  // why(invariant): the lane lock comes first, in its own statement, so the floor the write reads is the one a finished retirement left (a retirement holds the lane exclusively).
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE provider_usage_fact IN ROW EXCLUSIVE MODE`)
    return tx.execute<{ n: string }>(
    sql`
      WITH src AS (
        SELECT * FROM jsonb_to_recordset(${records}::jsonb) AS r(
         source text, provider text, provider_org_id uuid, provider_enterprise_id uuid,
         teammate_id uuid, actor_ref text, date date, tool text, model text, cost_type text,
         context_window text, cost_usd text, currency text,
         input_tokens text, output_tokens text, cache_read_tokens text,
         cache_creation_tokens text, requests text, web_search_requests text)
      ), v AS (
       SELECT * FROM src WHERE src.date >= ${PROVIDER_ARCHIVE_FLOOR}
      ), late AS (
        INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
       SELECT src.source, src.date, MIN(src.provider), now(), now(), 1
         FROM src WHERE src.date < ${PROVIDER_ARCHIVE_FLOOR}
        GROUP BY src.source, src.date
       ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1
       RETURNING 1
      ), written AS (
      INSERT INTO provider_usage_fact
        (source, provider, provider_org_id, provider_enterprise_id,
         teammate_id, actor_ref, date, tool, model, cost_type, context_window,
         region_id, org_unit_id, cost_owning_unit_id, dimension_source,
         cost_usd, currency, input_tokens, output_tokens,
         cache_read_tokens, cache_creation_tokens, requests, web_search_requests)
      SELECT
         v.source, v.provider, v.provider_org_id, v.provider_enterprise_id,
         v.teammate_id, v.actor_ref, v.date, v.tool, v.model, v.cost_type, v.context_window,
         ${dims.regionId}, ${dims.orgUnitId}, ${dims.costOwningUnitId}, ${DIMENSION_SOURCE_INGEST_SNAPSHOT},
         v.cost_usd::numeric, v.currency,
         v.input_tokens::bigint, v.output_tokens::bigint,
         v.cache_read_tokens::bigint, v.cache_creation_tokens::bigint, v.requests::bigint,
         v.web_search_requests::bigint
      FROM v
      ON CONFLICT (source, COALESCE(teammate_id::text, 'actor:' || lower(actor_ref)),
                   date, tool, COALESCE(model, ''), COALESCE(cost_type, ''), COALESCE(context_window, ''))
      DO UPDATE SET
        cost_usd = EXCLUDED.cost_usd,
        currency = EXCLUDED.currency,
        input_tokens = EXCLUDED.input_tokens,
        output_tokens = EXCLUDED.output_tokens,
        cache_read_tokens = EXCLUDED.cache_read_tokens,
        cache_creation_tokens = EXCLUDED.cache_creation_tokens,
        requests = EXCLUDED.requests,
        web_search_requests = EXCLUDED.web_search_requests,
        provider = EXCLUDED.provider,
        provider_org_id = EXCLUDED.provider_org_id,
        provider_enterprise_id = EXCLUDED.provider_enterprise_id,
        actor_ref = EXCLUDED.actor_ref,
        pulled_at = now()
      /*
       * ONLY WHEN SOMETHING CHANGED (issue 672, rule P4). A re-pull re-asserts
       * every fact in its window; nearly all of them are what is already
       * stored. Rewriting them stamped a fresh pulled_at on every row of every
       * day in the window, and pulled_at is what tells the usage rollup a day
       * needs rebuilding: an unchanged re-pull made the rollup rebuild the whole
       * window for everyone. With this guard an unchanged fact is not written,
       * keeps its pulled_at, and dirties nothing.
       *
       * The prune can therefore no longer be "rows whose pulled_at predates this
       * run" (an unchanged row's does). It is "rows this run did not assert":
       * pruneUnassertedProviderFacts, from the facts themselves.
       */
      WHERE (provider_usage_fact.cost_usd, provider_usage_fact.currency,
             provider_usage_fact.input_tokens, provider_usage_fact.output_tokens,
             provider_usage_fact.cache_read_tokens, provider_usage_fact.cache_creation_tokens,
             provider_usage_fact.requests, provider_usage_fact.web_search_requests,
             provider_usage_fact.provider, provider_usage_fact.provider_org_id,
             provider_usage_fact.provider_enterprise_id, provider_usage_fact.actor_ref)
        IS DISTINCT FROM
            (EXCLUDED.cost_usd, EXCLUDED.currency,
             EXCLUDED.input_tokens, EXCLUDED.output_tokens,
             EXCLUDED.cache_read_tokens, EXCLUDED.cache_creation_tokens,
             EXCLUDED.requests, EXCLUDED.web_search_requests,
             EXCLUDED.provider, EXCLUDED.provider_org_id,
             EXCLUDED.provider_enterprise_id, EXCLUDED.actor_ref)
      /*
       * raw_batch_id and data_refreshed_at are absent from BOTH lists on
       * purpose. Neither arm's source (actual_spend.raw_payload /
       * reconciliation_record.raw) carries either, so EXCLUDED would hold their
       * column DEFAULT — NULL — and assigning that would ERASE a batch id or
       * settle marker written by a future raw-capture writer on every
       * re-transform. A column an arm cannot derive is one it must not
       * overwrite.
       *
       * region_id, org_unit_id, cost_owning_unit_id and dimension_source are
       * DELIBERATELY ABSENT above. A re-transform refreshes money and NEVER
       * re-homes a historical day. Adding any of them here reintroduces issue
       * #44's defect and turns
       * tests/integration/provider/provider-transform.test.ts's
       * "a re-transform never re-homes" red — on both arms.
       *
       * teammate_id is absent too, and must stay absent: it is part of the
       * conflict key, so a conflict means it already equals EXCLUDED's. When an
       * actor RESOLVES the key changes, which makes that a fresh INSERT — the
       * first stamp of homing, not a refresh of it.
       */
      RETURNING 1
      )
      SELECT (SELECT COUNT(*) FROM written)::text AS n
    `,
    )
  })
  return Number([...rows][0]?.n ?? 0)
}

/**
 * Delete the facts of one source and window that this run did not assert: what
 * the provider revised away. Returns the people and days that lost a row, for
 * the caller to tell the rollup and the reconciliation (a deleted row leaves no
 * write instant behind for either to notice).
 *
 * `facts` is EVERYTHING the run asserted for the source and window, written or
 * not. The comparison is the grain key itself, member by member, as the unique
 * index spells it, and the identity is computed in SQL from the same two
 * fields the index uses, so the two cannot disagree about case.
 *
 * DAY BY DAY: one statement per day of the window, each given only that day's
 * keys. The keys of a whole window for a large estate are millions; a day's are
 * tens of thousands. A day the run asserted nothing for is emptied.
 */
export async function pruneUnassertedProviderFacts(
  db: Db,
  scope: { source: string; days: readonly string[] },
  facts: readonly FactRow[],
): Promise<{ teammateId: string | null; date: string; tool: string }[]> {
  const byDay = new Map<string, FactRow[]>()
  for (const f of facts) {
    const day = byDay.get(f.date)
    if (day) day.push(f)
    else byDay.set(f.date, [f])
  }
  const removed: { teammateId: string | null; date: string; tool: string }[] = []
  const [floorRow] = [
    ...(await db.execute<{ floor: string | null }>(sql`
      SELECT archived_through::text AS floor FROM provider_usage_archive_state WHERE id = 'singleton'`)),
  ]
  const floor = floorRow?.floor ?? null
  for (const day of scope.days) {
    if (floor !== null && day < floor) continue
    const asserted = JSON.stringify(
      (byDay.get(day) ?? []).map((f) => ({
        teammate_id: f.teammateId,
        actor_ref: f.actorRef,
        tool: f.tool,
        model: f.model,
        cost_type: f.costType,
        context_window: f.contextWindow,
      })),
    )
    const rows = await db.execute<{ teammate_id: string | null; date: string; tool: string }>(sql`
      DELETE FROM provider_usage_fact f
       WHERE f.source = ${scope.source}
         AND f.date = ${day}::date
         AND NOT EXISTS (
           SELECT 1
             FROM jsonb_to_recordset(${asserted}::jsonb) AS a(
               teammate_id uuid, actor_ref text, tool text, model text, cost_type text, context_window text)
            WHERE COALESCE(a.teammate_id::text, 'actor:' || lower(a.actor_ref))
                  = COALESCE(f.teammate_id::text, 'actor:' || lower(f.actor_ref))
              AND a.tool = f.tool
              AND COALESCE(a.model, '') = COALESCE(f.model, '')
              AND COALESCE(a.cost_type, '') = COALESCE(f.cost_type, '')
              AND COALESCE(a.context_window, '') = COALESCE(f.context_window, '')
         )
      RETURNING f.teammate_id::text AS teammate_id, f.date::text AS date, f.tool AS tool`)
    for (const r of rows) removed.push({ teammateId: r.teammate_id, date: r.date, tool: r.tool })
  }
  return removed
}
