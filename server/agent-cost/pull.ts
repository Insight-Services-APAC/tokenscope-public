import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { AgentCostConfig } from './config'
import { CONTAINER_NOT_FOUND, createBlobReader, type BlobReader, type TokenProvider } from './blob'
import {
  aggregateMonth,
  deliveryOf,
  discoverRunsWithNotes,
  exportLabel,
  groupMonths,
  monthRunId,
  type AgentDay,
  type MonthAggregate,
  type MonthRuns,
} from './export-read'

type Db = PostgresJsDatabase<Record<string, unknown>>

export type AgentCostOutcome = 'ok' | 'missing' | 'denied' | 'throttled' | 'failed' | 'schema'

export interface AgentCostPull {
  outcome: AgentCostOutcome
  detail: string | null
  monthsFound: number
  monthsRead: number
  monthsUnchanged: number
  agentsWritten: number
  dayRows: number
  rowsRead: number
  malformedRows: number
  duplicateScopeRows: number
  deliveredThrough: string | null
  stoppedBy?: 'deadline' | 'throttled'
}

export interface AgentCostPullOptions {
  now?: () => number
  deadline?: number
  reader?: BlobReader
  tokenProvider?: TokenProvider
}

const DENIED_DETAIL = 'The export container refused the read. Grant read on the container (Storage Blob Data Reader) to the app identity.'

interface MonthRead {
  runKey: string
  malformedRows: number
  firstMalformedDay: string | null
}

export async function pullAgentCost(db: Db, config: AgentCostConfig, opts: AgentCostPullOptions = {}): Promise<AgentCostPull & { retryAfterMs?: number }> {
  const now = opts.now ?? Date.now
  const deadline = opts.deadline ?? Infinity
  const reader = opts.reader ?? createBlobReader(config.containerUrl, { tokenProvider: opts.tokenProvider, deadline: opts.deadline })
  const out: AgentCostPull & { retryAfterMs?: number } = {
    outcome: 'ok',
    detail: null,
    monthsFound: 0,
    monthsRead: 0,
    monthsUnchanged: 0,
    agentsWritten: 0,
    dayRows: 0,
    rowsRead: 0,
    malformedRows: 0,
    duplicateScopeRows: 0,
    deliveredThrough: null,
  }
  let firstTagged: string | null = null
  const fail = (f: { kind: string; detail?: string; retryAfterMs?: number }) => {
    out.outcome = f.kind as AgentCostOutcome
    out.detail =
      f.kind === 'denied' ? DENIED_DETAIL
        : f.kind === 'missing' ? `The export container or folder was not found${f.detail ? ` (${f.detail})` : ''}. Check the container address and the export folder.`
        : f.kind === 'throttled' ? 'Azure Storage asked us to slow down; the next read waits for its retry time.'
        : f.kind === 'schema' ? (f.detail ?? 'The export has an unexpected shape.')
        : `The export could not be read: ${f.detail ?? 'unknown error'}`
    if (f.kind === 'throttled') {
      out.stoppedBy = 'throttled'
      out.retryAfterMs = f.retryAfterMs
    }
  }

  const found = await discoverRunsWithNotes(reader, config.path)
  if (found.kind !== 'ok') {
    fail(found)
    await writeStatus(db, out, null, now, false)
    return out
  }
  const { runs, notes: discoveryNotes } = found.value
  const months = groupMonths(runs)
  out.monthsFound = months.length
  if (months.length === 0) out.detail = 'No export run has been delivered under this path yet.'

  const reads = await loadMonthReads(db)
  for (const month of [...months].reverse()) {
    const runKey = monthRunId(month)
    if (now() >= deadline) {
      out.stoppedBy = 'deadline'
      break
    }
    // why(invariant): the read record, not the cost rows, says a month was read, so a month with no tagged rows is not read again until its run changes.
    if (reads.get(month.monthFrom)?.runKey === runKey) {
      out.monthsUnchanged++
      continue
    }
    const agg = await aggregateMonth(reader, month, { stop: () => now() >= deadline })
    if (agg.kind === 'deadline') {
      out.stoppedBy = 'deadline'
      break
    }
    if (agg.kind !== 'ok') {
      // why(invariant): a month whose files are bad is passed over and the other months are read; a refusal, a limit or a missing container is about the whole export.
      const fileGone = agg.kind === 'missing' && agg.detail !== CONTAINER_NOT_FOUND
      const thisMonthOnly = fileGone || agg.kind === 'schema' || agg.kind === 'failed'
      if (!thisMonthOnly || out.outcome === 'ok') fail(fileGone ? { kind: 'failed', detail: `a file of the export from ${month.monthFrom} was not found` } : agg)
      if (thisMonthOnly) continue
      break
    }
    out.monthsRead++
    out.rowsRead += agg.value.rowsRead
    out.malformedRows += agg.value.malformedRows
    out.duplicateScopeRows += agg.value.duplicateScopeRows
    out.agentsWritten += await writeMonth(db, month, runKey, agg.value)
    out.dayRows += agg.value.rows.length
    reads.set(month.monthFrom, { runKey, malformedRows: agg.value.malformedRows, firstMalformedDay: agg.value.firstMalformedDay })
    if (agg.value.rows.length > 0) {
      const first = agg.value.rows[0]!.day
      if (firstTagged === null || first < firstTagged) firstTagged = first
    }
  }

  if (out.stoppedBy === 'deadline' && out.outcome === 'ok') out.detail = 'The read ran out of time; the next run continues.'
  const complete = out.outcome === 'ok' && out.stoppedBy === undefined
  if (complete) {
    const holds = new Map<string, string>()
    let heldRows = 0
    let heldFrom: string | null = null
    for (const m of months) {
      const r = reads.get(m.monthFrom)
      if (!r || r.firstMalformedDay === null) continue
      holds.set(m.monthFrom, r.firstMalformedDay)
      heldRows += r.malformedRows
      if (heldFrom === null || r.firstMalformedDay < heldFrom) heldFrom = r.firstMalformedDay
    }
    const delivery = deliveryOf(runs, holds)
    out.deliveredThrough = delivery.through
    const notes: string[] = [...discoveryNotes]
    for (const s of delivery.stopped) {
      notes.push(`Export ${exportLabel(s.exportFolder, config.path)} has not run since ${s.lastRunDay}; it no longer counts toward delivery.`)
    }
    if (heldRows > 0) notes.push(`${heldRows} tagged export rows could not be read and were skipped; delivery is held before ${heldFrom}.`)
    if (out.duplicateScopeRows > 0) notes.push(`Two exports cover the same resources (${out.duplicateScopeRows} rows seen twice and counted once).`)
    if (notes.length > 0) out.detail = notes.join(' ')
    // why(invariant): every stored month was read in full on this pass or an earlier one, so the first tagged day is read back from the stored days instead of kept from a stale value.
    const [first] = [...(await db.execute<{ d: string | null }>(sql`SELECT min(day)::text AS d FROM agent_cost_day`))]
    firstTagged = first?.d ?? null
  }
  await writeStatus(db, out, firstTagged, now, complete)
  return out
}

async function loadMonthReads(db: Db): Promise<Map<string, MonthRead>> {
  const rows = [
    ...(await db.execute<{ month: string; run_key: string; malformed_tagged_rows: number; first_malformed_day: string | null }>(sql`
      SELECT month::text AS month, run_key, malformed_tagged_rows, first_malformed_day::text AS first_malformed_day
        FROM agent_cost_month_read`)),
  ]
  return new Map(rows.map((r) => [r.month, { runKey: r.run_key, malformedRows: r.malformed_tagged_rows, firstMalformedDay: r.first_malformed_day }]))
}

// why(invariant): reading a month replaces it (every stored day in it goes, the new aggregate comes in, one transaction), so a correction or an emptied month is carried through.
async function writeMonth(db: Db, month: MonthRuns, runKey: string, agg: MonthAggregate): Promise<number> {
  const rows: AgentDay[] = agg.rows
  const agents = new Map<string, { resource: string; name: string; first_day: string; last_day: string }>()
  for (const r of rows) {
    const k = `${r.foundryResource}\u0000${r.name}`
    const a = agents.get(k)
    if (!a) agents.set(k, { resource: r.foundryResource, name: r.name, first_day: r.day, last_day: r.day })
    else {
      if (r.day < a.first_day) a.first_day = r.day
      if (r.day > a.last_day) a.last_day = r.day
    }
  }
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM agent_cost_day
       WHERE day BETWEEN ${month.monthFrom}::date AND ${month.monthTo}::date`)
    if (rows.length > 0) {
      const ids = [
        ...(await tx.execute<{ id: string; foundry_resource: string; name: string }>(sql`
          INSERT INTO agent (kind, foundry_resource, name, first_seen, last_seen)
          SELECT 'foundry', r.resource, r.name, r.first_day, r.last_day
            FROM jsonb_to_recordset(${JSON.stringify([...agents.values()])}::jsonb)
                 AS r(resource text, name text, first_day date, last_day date)
          ON CONFLICT (kind, (coalesce(foundry_resource, '')), name) WHERE kind = 'foundry' DO UPDATE
            SET first_seen = LEAST(agent.first_seen, EXCLUDED.first_seen),
                last_seen = GREATEST(agent.last_seen, EXCLUDED.last_seen)
          RETURNING id, foundry_resource, name`)),
      ]
      const idOf = new Map(ids.map((a) => [`${a.foundry_resource}\u0000${a.name}`, a.id]))
      const costRows = rows.map((r) => ({
        agent_id: idOf.get(`${r.foundryResource}\u0000${r.name}`)!,
        day: r.day,
        cost_usd: r.costUsd,
        billing_currency: r.billingCurrency,
        cost_billing: r.costBilling,
      }))
      await tx.execute(sql`
        INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id)
        SELECT r.agent_id, r.day, r.cost_usd, r.billing_currency, r.cost_billing, ${runKey}
          FROM jsonb_to_recordset(${JSON.stringify(costRows)}::jsonb)
               AS r(agent_id uuid, day date, cost_usd numeric, billing_currency text, cost_billing numeric)`)
    }
    await tx.execute(sql`
      INSERT INTO agent_cost_month_read (month, run_key, read_at, malformed_tagged_rows, first_malformed_day)
      VALUES (${month.monthFrom}::date, ${runKey}, now(), ${agg.malformedRows}, ${agg.firstMalformedDay}::date)
      ON CONFLICT (month) DO UPDATE SET
        run_key = EXCLUDED.run_key,
        read_at = EXCLUDED.read_at,
        malformed_tagged_rows = EXCLUDED.malformed_tagged_rows,
        first_malformed_day = EXCLUDED.first_malformed_day`)
  })
  return agents.size
}

async function writeStatus(
  db: Db,
  out: AgentCostPull & { retryAfterMs?: number },
  firstTagged: string | null,
  now: () => number,
  complete: boolean,
): Promise<void> {
  const retryAfter = out.retryAfterMs !== undefined ? new Date(now() + out.retryAfterMs).toISOString() : null
  const delivered = complete ? out.deliveredThrough : null
  // why(invariant): a complete pass stores delivered_through and first_tagged_day as recomputed, so they can move back; a pass that stopped early saw only some months, so it leaves delivered_through alone and first_tagged_day only moves earlier (LEAST).
  await db.execute(sql`
    INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day, last_run_at, last_outcome, last_detail, retry_after)
    VALUES (1, ${delivered}::date, ${firstTagged}::date, now(), ${out.outcome}, ${out.detail}, ${retryAfter}::timestamptz)
    ON CONFLICT (id) DO UPDATE SET
      delivered_through = CASE WHEN ${complete}::boolean THEN EXCLUDED.delivered_through ELSE agent_cost_read_status.delivered_through END,
      first_tagged_day = CASE WHEN ${complete}::boolean THEN EXCLUDED.first_tagged_day
                              ELSE LEAST(agent_cost_read_status.first_tagged_day, EXCLUDED.first_tagged_day) END,
      last_run_at = EXCLUDED.last_run_at,
      last_outcome = EXCLUDED.last_outcome,
      last_detail = EXCLUDED.last_detail,
      retry_after = EXCLUDED.retry_after`)
}
