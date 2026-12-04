import { randomBytes } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { noteTiming, timePhase } from '../observability/request-timing'
import { splitBounds, type LiveCopy, type RollupGate } from './rollup-gate'
import { liveOf } from './m365-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

// why(perf): on a busy day each gated My usage reader re-read the same tens of thousands of live rows through the view; one copy per request replaces those scans.
// why(invariant): My usage runs in REPEATABLE READ, so the copy and every reader see one snapshot, and each live arm keeps all of its own predicates.

const LIVE_VIEW = liveOf('v_resolved_usage')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COPY_NAME_RE = /^ts_me_live_[0-9a-f]{16}$/
const isIso = (v: string) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v

export function liveCopyRows(gate: RollupGate | null | undefined, teammateId: string, liveFrom: string, endIso: string) {
  const c = gate?.live
  return c
    && c.teammateId === teammateId
    && COPY_NAME_RE.test(c.relation)
    && Date.parse(c.from) <= Date.parse(liveFrom)
    && Date.parse(endIso) <= Date.parse(c.to)
    ? sql.raw(`pg_temp.${c.relation}`)
    : null
}

export function liveRows(gate: RollupGate, teammateId: string, liveFrom: string, endIso: string) {
  return liveCopyRows(gate, teammateId, liveFrom, endIso) ?? LIVE_VIEW
}

export async function withLiveCopy(
  tx: Tx,
  teammateId: string,
  gates: ReadonlyArray<RollupGate | null>,
  windows: ReadonlyArray<{ startIso: string; endIso: string }>,
): Promise<Array<RollupGate | null>> {
  let lo: number | null = null
  let hi: number | null = null
  for (const [i, g] of gates.entries()) {
    const w = windows[i]
    const b = g && w ? splitBounds(g, w) : null
    if (!b || !w || Date.parse(b.liveFrom) >= Date.parse(w.endIso)) continue
    if (lo === null || Date.parse(b.liveFrom) < lo) lo = Date.parse(b.liveFrom)
    if (hi === null || Date.parse(w.endIso) > hi) hi = Date.parse(w.endIso)
  }
  if (lo === null || hi === null) return [...gates]
  const from = new Date(lo).toISOString()
  const to = new Date(hi).toISOString()
  const relation = `ts_me_live_${randomBytes(8).toString('hex')}`
  // why(security): DO takes no bind parameters, so every value written into it is checked first: a uuid, two ISO instants and a name of our own making.
  if (!UUID_RE.test(teammateId) || !isIso(from) || !isIso(to) || !COPY_NAME_RE.test(relation)) return [...gates]
  // why(invariant): a failed copy (no TEMP privilege, a read-only transaction) is caught in the DO block's own subtransaction, so the request stays usable and every reader reads the view.
  const made = await timePhase('u-live-copy', async () => {
    await tx.execute(sql.raw(`DO $ts_me_live$ BEGIN
  CREATE TEMP TABLE ${relation} ON COMMIT DROP AS
    SELECT * FROM public.v_resolved_usage
     WHERE teammate_id = '${teammateId}'::uuid
       AND ts_event >= '${from}'::timestamptz
       AND ts_event <  '${to}'::timestamptz
       AND (tool <> 'm365-copilot' OR public.m365_usage_visible());
EXCEPTION WHEN others THEN
  NULL;
END $ts_me_live$`))
    const [row] = [...(await tx.execute<{ ok: boolean }>(sql`SELECT to_regclass(${`pg_temp.${relation}`}) IS NOT NULL AS ok`))]
    return row?.ok === true
  })
  noteTiming('live-copy', made ? 'on' : 'off')
  if (!made) return [...gates]
  const live: LiveCopy = { teammateId, from, to, relation }
  return gates.map((g) => (g ? { ...g, live } : g))
}
