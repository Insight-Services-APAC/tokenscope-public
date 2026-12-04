import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import type { ChainLink, WalkEnd } from '../../shared/placement/placement-check'
import type { ReadCadence } from '../../shared/org-setup/contract'
import { recordAuditEvent } from '../db/audit'
import { makePlacementStore } from './placement-store'
import { MAX_CHAIN_HOPS, directoryAttributesOf, type PlacementConfig, type PlacementEvidence } from './region-derivation'

type Db = PostgresJsDatabase<typeof schema>

export const PLACEMENT_CHECK_PASS_LIMIT = 150

const DEMO_EMAIL_PREFIX = 'demo-'

const FAILED_WALK_ENDS: readonly WalkEnd[] = ['graph-error', 'not-in-directory']

export function placementCheckPopulationSql(t: SQL): SQL {
  return sql`(${t}.is_active AND NOT ${t}.provisional
    AND ${t}.entra_oid NOT LIKE 'provisional:%'
    AND lower(${t}.email) NOT LIKE ${`${DEMO_EMAIL_PREFIX}%`})`
}

export interface PlacementCycle {
  id: string
  startedAt: string
}

export async function currentPlacementCycle(db: Pick<Db, 'execute'>): Promise<PlacementCycle | null> {
  const rows = await db.execute<{ id: string; started_at: string }>(sql`
    SELECT id::text AS id, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at
    FROM placement_check_cycle
    ORDER BY started_at DESC, id DESC
    LIMIT 1`)
  const r = [...rows][0]
  return r ? { id: r.id, startedAt: r.started_at } : null
}

export async function startPlacementCycle(db: Pick<Db, 'execute'>, startedBy: string | null): Promise<PlacementCycle> {
  const rows = await db.execute<{ id: string; started_at: string }>(sql`
    INSERT INTO placement_check_cycle (started_by) VALUES (${startedBy}::uuid)
    RETURNING id::text AS id, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at`)
  const r = [...rows][0]!
  return { id: r.id, startedAt: r.started_at }
}

export async function startPlacementCycleIfNoneSince(
  db: Pick<Db, 'transaction'>,
  since: Date,
  audit: { readCadence: ReadCadence },
): Promise<PlacementCycle | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE placement_check_cycle IN SHARE ROW EXCLUSIVE MODE`)
    const rows = await tx.execute<{ id: string; started_at: string }>(sql`
      INSERT INTO placement_check_cycle (started_by)
      SELECT NULL::uuid
      WHERE NOT EXISTS (SELECT 1 FROM placement_check_cycle WHERE started_at >= ${since.toISOString()}::timestamptz)
      RETURNING id::text AS id, to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at`)
    const r = [...rows][0]
    if (!r) return null
    await recordAuditEvent(tx, {
      eventType: 'placement-check-started',
      actorSystem: 'placement-check',
      subjectKind: 'placement_check_cycle',
      subjectId: r.id,
      payload: { cycle_id: r.id, trigger: 'schedule', read_cadence: audit.readCadence },
    })
    return { id: r.id, startedAt: r.started_at }
  })
}

export interface PlacementCheckQueueRow {
  id: string
  entraOid: string
  email: string
}

export async function selectPlacementCheckQueue(
  db: Pick<Db, 'execute'>,
  opts: { cycleId: string; retryFailed: boolean; limit: number },
): Promise<PlacementCheckQueueRow[]> {
  const pending = opts.retryFailed
    ? failedInCycleSql(opts.cycleId)
    : sql`(pe.teammate_id IS NULL OR pe.cycle_id <> ${opts.cycleId}::uuid)`
  const rows = await db.execute<{ id: string; entra_oid: string; email: string }>(sql`
    SELECT t.id::text AS id, t.entra_oid, t.email
    FROM teammate t
    LEFT JOIN placement_evidence pe ON pe.teammate_id = t.id
    WHERE ${placementCheckPopulationSql(sql`t`)} AND ${pending}
    ORDER BY pe.gathered_at ASC NULLS FIRST, t.id
    LIMIT ${opts.limit}`)
  return [...rows].map((r) => ({ id: r.id, entraOid: r.entra_oid, email: r.email }))
}

function failedInCycleSql(cycleId: string): SQL {
  return sql`(pe.cycle_id = ${cycleId}::uuid AND pe.walk_end IN ${[...FAILED_WALK_ENDS]})`
}

export async function countPlacementCheckFailed(db: Pick<Db, 'execute'>, cycleId: string | null): Promise<number> {
  if (!cycleId) return 0
  const rows = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM teammate t JOIN placement_evidence pe ON pe.teammate_id = t.id
    WHERE ${placementCheckPopulationSql(sql`t`)} AND ${failedInCycleSql(cycleId)}`)
  return Number([...rows][0]?.n ?? 0)
}

export async function countPlacementCheckRemaining(db: Pick<Db, 'execute'>, cycleId: string | null): Promise<number> {
  if (!cycleId) return 0
  const rows = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM teammate t
    WHERE ${placementCheckPopulationSql(sql`t`)}
      AND NOT EXISTS (
        SELECT 1 FROM placement_evidence pe WHERE pe.teammate_id = t.id AND pe.cycle_id = ${cycleId}::uuid
      )`)
  return Number([...rows][0]?.n ?? 0)
}

export async function upsertPlacementEvidence(
  db: Pick<Db, 'execute'>,
  row: { teammateId: string; cycleId: string; lookup: 'oid' | 'email'; evidence: PlacementEvidence },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO placement_evidence (teammate_id, gathered_at, cycle_id, lookup, attributes, chain, walk_end)
    VALUES (${row.teammateId}::uuid, clock_timestamp(), ${row.cycleId}::uuid, ${row.lookup},
            ${JSON.stringify(row.evidence.attributes)}::jsonb, ${JSON.stringify(row.evidence.chain)}::jsonb,
            ${row.evidence.walkEnd})
    ON CONFLICT (teammate_id) DO UPDATE SET
      gathered_at = EXCLUDED.gathered_at, cycle_id = EXCLUDED.cycle_id, lookup = EXCLUDED.lookup,
      attributes = EXCLUDED.attributes, chain = EXCLUDED.chain, walk_end = EXCLUDED.walk_end`)
}

export const PLACEMENT_EVIDENCE_BATCH = 500

export async function upsertPlacementEvidenceBatch(
  db: Pick<Db, 'execute'>,
  cycleId: string,
  rows: readonly { teammateId: string; lookup: 'oid' | 'email'; evidence: PlacementEvidence }[],
): Promise<void> {
  if (rows.length === 0) return
  const payload = rows.map((r) => ({
    teammate_id: r.teammateId,
    lookup: r.lookup,
    attributes: r.evidence.attributes,
    chain: r.evidence.chain,
    walk_end: r.evidence.walkEnd,
  }))
  await db.execute(sql`
    INSERT INTO placement_evidence (teammate_id, gathered_at, cycle_id, lookup, attributes, chain, walk_end)
    SELECT e.teammate_id, clock_timestamp(), ${cycleId}::uuid, e.lookup, e.attributes, e.chain, e.walk_end
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
           AS e(teammate_id uuid, lookup text, attributes jsonb, chain jsonb, walk_end text)
    ON CONFLICT (teammate_id) DO UPDATE SET
      gathered_at = EXCLUDED.gathered_at, cycle_id = EXCLUDED.cycle_id, lookup = EXCLUDED.lookup,
      attributes = EXCLUDED.attributes, chain = EXCLUDED.chain, walk_end = EXCLUDED.walk_end`)
}

export async function loadPlacementConfig(db: Db): Promise<PlacementConfig> {
  const store = makePlacementStore(db)
  const rules = await store.loadDirectoryRegionRules()
  const leaderMap = await store.loadActiveRegionLeaders()
  const unitOwnerMap = await store.loadActiveUnitOwners()
  return { rules, leaderMap, unitOwnerMap, maxHops: MAX_CHAIN_HOPS }
}

export function evidenceFromRow(row: { attributes: unknown; chain: unknown; walk_end: string }): PlacementEvidence {
  const attrs = (row.attributes ?? {}) as Record<string, string | null | undefined>
  const base = directoryAttributesOf(null)
  for (const key of Object.keys(base) as Array<keyof typeof base>) base[key] = attrs[key] ?? null
  const chain = Array.isArray(row.chain) ? (row.chain as ChainLink[]) : []
  return { attributes: base, chain, walkEnd: row.walk_end as WalkEnd }
}
