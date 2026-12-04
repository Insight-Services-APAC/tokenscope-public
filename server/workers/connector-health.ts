import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'

export interface ConnectorHealthResult {
  pendingConflictsScanned: number
  alertsDispatched: number
  skippedExisting: number
  agedOwedBills: number
}

const OWED_BILL_GRACE_DAYS = 7

type SyncConflictRow = {
  id: string
  connector_id: string
  target_table: string
  target_pk: string
  manual_row_snapshot: Record<string, unknown>
  sync_row_payload: Record<string, unknown>
} & Record<string, unknown>

interface FieldDiff {
  field: string
  manual: string
  sync: string
}

export async function runConnectorHealth(
  db: PostgresJsDatabase<typeof schema>,
  _opts?: { now?: Date },
): Promise<ConnectorHealthResult> {
  const runStarted = await startRun(db)
  const rows = await db.execute<SyncConflictRow>(sql`
    SELECT
      id::text AS id,
      connector_id,
      target_table,
      target_pk::text AS target_pk,
      manual_row_snapshot,
      sync_row_payload
    FROM sync_conflict
    WHERE resolution = 'pending'
    ORDER BY detected_at
  `)

  let dispatched = 0
  let skipped = 0
  for (const r of rows) {
    const manual = isRecord(r.manual_row_snapshot) ? r.manual_row_snapshot : {}
    const sync = isRecord(r.sync_row_payload) ? r.sync_row_payload : {}
    const diff = findFirstDiff(manual, sync)
    const { line, regionId } = await describeConflict(db, r)
    const reported = await reportCondition(
      db,
      'sync-conflict',
      { key: `sync-conflict:${r.id}`, regionId, projectId: r.target_table === 'project' ? r.target_pk : null },
      {
        line,
        sync_conflict_id: r.id,
        field: diff?.field ?? 'Field',
        manual: diff?.manual ?? '—',
        sync: diff?.sync ?? '—',
        source: r.connector_id,
        target_table: r.target_table,
      },
    )
    if (reported.opened) dispatched += 1
    else skipped += 1
  }
  await clearUnseen(db, 'sync-conflict', runStarted)

  const agedRows = await db.execute<{ aged: string }>(sql`
    SELECT count(*)::text AS aged
    FROM pending_placement
    WHERE placed_at IS NULL
      AND first_seen_at < now() - (${OWED_BILL_GRACE_DAYS} * INTERVAL '1 day')
  `)
  const agedOwedBills = Number(agedRows[0]?.aged ?? '0')
  if (agedOwedBills > 0) {
    await reportCondition(
      db,
      'connector-health',
      { key: 'owed-bills-aged' },
      {
        line: `${agedOwedBills} owed bill${agedOwedBills === 1 ? '' : 's'} un-placed past ${OWED_BILL_GRACE_DAYS} days`,
        aged_owed_bills: true,
        count: agedOwedBills,
        grace_days: OWED_BILL_GRACE_DAYS,
      },
    )
  }
  await clearUnseen(db, 'connector-health', runStarted)

  return {
    pendingConflictsScanned: rows.length,
    alertsDispatched: dispatched,
    skippedExisting: skipped,
    agedOwedBills,
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function findFirstDiff(
  manual: Record<string, unknown>,
  sync: Record<string, unknown>,
): FieldDiff | null {
  const seen = new Set<string>()
  const order: string[] = []
  for (const k of Object.keys(manual)) {
    seen.add(k)
    order.push(k)
  }
  for (const k of Object.keys(sync)) {
    if (!seen.has(k)) order.push(k)
  }
  for (const k of order) {
    const m = manual[k]
    const s = sync[k]
    if (!deepEqual(m, s)) {
      return { field: humanizeField(k), manual: format(m), sync: format(s) }
    }
  }
  return null
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return a == null && b == null
  if (typeof a !== typeof b) return false
  if (typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    const bArr = b as unknown[]
    if (a.length !== bArr.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], bArr[i])) return false
    }
    return true
  }
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj)
  const bKeys = Object.keys(bObj)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, k)) return false
    if (!deepEqual(aObj[k], bObj[k])) return false
  }
  return true
}

function format(v: unknown): string {
  if (v == null) return '—'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

function humanizeField(k: string): string {
  const spaced = k
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

async function describeConflict(
  db: PostgresJsDatabase<typeof schema>,
  r: SyncConflictRow,
): Promise<{ line: string; regionId: string | null }> {
  if (r.target_table === 'project') {
    const rows = await db.execute<{ display_name: string; region_id: string | null }>(sql`
      SELECT display_name, region_id::text AS region_id FROM project WHERE id = ${r.target_pk}::uuid LIMIT 1
    `)
    const proj = rows[0]
    if (proj) {
      return { line: `${r.connector_id} reports conflict on project ${proj.display_name}`, regionId: proj.region_id }
    }
  }
  return { line: `${r.connector_id} reports a conflict on ${r.target_table}`, regionId: null }
}
