import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

const DEFAULT_HOT_DAYS = 90

export interface PartitionRef {
  name: string
  month: string
  rows: number
  costUsd: string
  tokens: string
}

export type PartitionExporter = (db: Db, part: PartitionRef) => Promise<{ rowsExported: number }>

const blobExportNotConfigured: PartitionExporter = async () => {
  throw new Error(
    'archive-ledger: blob exporter not configured (LEDGER_ARCHIVE_BLOB_*); refusing to drop a partition without a verified export',
  )
}

export interface ArchiveLedgerResult {
  enabled: boolean
  hotDays: number
  boundary: string | null
  archived: string[]
  skipped: { name: string; reason: string }[]
}

export async function runArchiveLedger(
  db: Db,
  opts: { enabled?: boolean; hotDays?: number; exporter?: PartitionExporter } = {},
): Promise<ArchiveLedgerResult> {
  const enabled = opts.enabled ?? process.env.LEDGER_ARCHIVE_ENABLED === 'true'
  const hotDays = opts.hotDays ?? Number(process.env.LEDGER_HOT_DAYS ?? DEFAULT_HOT_DAYS)
  if (!enabled) {
    return { enabled: false, hotDays, boundary: null, archived: [], skipped: [] }
  }
  const floorDays = process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS
    ? Number(process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS)
    : null
  if (opts.enabled !== true && (floorDays == null || floorDays < hotDays)) {
    throw new Error(
      `archive-ledger: rollup freeze-floor (${floorDays ?? 'unset'}d) must be set and >= hot window (${hotDays}d) before archiving`,
    )
  }
  const exporter = opts.exporter ?? blobExportNotConfigured

  const eligible = await db.execute<{ name: string; month: string; boundary: string }>(sql`
    WITH boundary AS (SELECT ((now() AT TIME ZONE 'UTC')::date - ${hotDays}::int) AS d)
    SELECT c.relname AS name,
           to_char(to_date(substring(c.relname from '([0-9]{4}_[0-9]{2})$'), 'YYYY_MM'), 'YYYY-MM-01') AS month,
           (SELECT d::text FROM boundary) AS boundary
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'attribution_record'
      AND c.relname ~ '^attribution_record_[0-9]{4}_[0-9]{2}$'
      AND (to_date(substring(c.relname from '([0-9]{4}_[0-9]{2})$'), 'YYYY_MM') + INTERVAL '1 month')::date
          <= (SELECT d FROM boundary)
    ORDER BY c.relname
  `)
  const rows = [...eligible]
  const boundary = rows[0]?.boundary ?? null

  const archived: string[] = []
  const skipped: { name: string; reason: string }[] = []

  for (const e of rows) {
    const monthStart = e.month
    const [part] = await db.execute<{ rows: string; cost: string; tokens: string }>(sql`
      SELECT count(*)::text AS rows, COALESCE(sum(cost_usd), 0)::text AS cost, COALESCE(sum(tokens), 0)::text AS tokens
      FROM attribution_record
      WHERE ts_event >= (${monthStart}::timestamp AT TIME ZONE 'UTC')
        AND ts_event < ((${monthStart}::date + INTERVAL '1 month')::timestamp AT TIME ZONE 'UTC')
    `)
    const partRows = Number(part?.rows ?? 0)
    if (partRows === 0) continue
    const [roll] = await db.execute<{ cost: string; tokens: string }>(sql`
      SELECT COALESCE(sum(total_cost_usd), 0)::text AS cost, COALESCE(sum(total_tokens), 0)::text AS tokens
      FROM spend_rollup_daily
      WHERE period_start >= (${monthStart}::timestamp AT TIME ZONE 'UTC')
        AND period_start < ((${monthStart}::date + INTERVAL '1 month')::timestamp AT TIME ZONE 'UTC')
    `)
    const costMatch = (part?.cost ?? '') === (roll?.cost ?? '\u0000')
    const tokMatch = BigInt(part?.tokens ?? '-1') === BigInt(roll?.tokens ?? '-2')
    if (!costMatch || !tokMatch) {
      skipped.push({ name: e.name, reason: `rollup mismatch (partition cost ${part?.cost}/${part?.tokens} vs rollup ${roll?.cost}/${roll?.tokens})` })
      break
    }

    const ref: PartitionRef = { name: e.name, month: monthStart, rows: partRows, costUsd: part!.cost, tokens: part!.tokens }
    let exported: { rowsExported: number }
    try {
      exported = await exporter(db, ref)
    } catch (err) {
      skipped.push({ name: e.name, reason: `export failed: ${err instanceof Error ? err.message : String(err)}` })
      break
    }
    if (exported.rowsExported !== partRows) {
      skipped.push({ name: e.name, reason: `export row mismatch (${exported.rowsExported} vs ${partRows})` })
      break
    }

    await db.execute(sql`ALTER TABLE attribution_record DETACH PARTITION ${sql.raw(`"${e.name}"`)}`)
    await db.execute(sql`DROP TABLE ${sql.raw(`"${e.name}"`)}`)
    await db.execute(sql`
      UPDATE ledger_archive_state
      SET archived_through = GREATEST(
            COALESCE(archived_through, '-infinity'::timestamptz),
            ((${monthStart}::date + INTERVAL '1 month')::timestamp AT TIME ZONE 'UTC')),
          updated_at = now()
      WHERE id = 'singleton'`)
    archived.push(e.name)
  }

  return { enabled, hotDays, boundary, archived, skipped }
}
