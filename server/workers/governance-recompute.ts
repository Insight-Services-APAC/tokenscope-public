import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { sql } from 'drizzle-orm'
import { recomputeGovernanceVerdicts, RECOMPUTE_DEFAULT_BATCH } from '../governance/recompute'
import { isRealUtcDay } from '../../shared/schemas/activity'
import { isUuid } from '../utils/uuid'

type Db = PostgresJsDatabase<typeof schema>
type SqlRunner = Pick<Db, 'execute'>

const KV_MOUNT = 'governance-recompute'
const KV_CURSOR_KEY = 'cursor'

interface Cursor {
  date: string
  id: string
}

function parseCursor(raw: string | undefined): Cursor | null {
  if (raw == null) return null
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (typeof o.date !== 'string' || !isRealUtcDay(o.date)) return null
  if (typeof o.id !== 'string' || !isUuid(o.id)) return null
  return { date: o.date, id: o.id }
}

async function loadCursor(db: SqlRunner): Promise<Cursor | null> {
  const rows = await db.execute<{ value: string }>(sql`
    SELECT value FROM kv_store WHERE mount = ${KV_MOUNT} AND key = ${KV_CURSOR_KEY}
  `)
  return parseCursor([...rows][0]?.value)
}

async function saveCursor(db: SqlRunner, cursor: Cursor): Promise<void> {
  const value = JSON.stringify(cursor)
  await db.execute(sql`
    INSERT INTO kv_store (mount, key, value, expires_at, updated_at)
    VALUES (${KV_MOUNT}, ${KV_CURSOR_KEY}, ${value}, NULL, now())
    ON CONFLICT (mount, key) DO UPDATE
      SET value = EXCLUDED.value, expires_at = NULL, updated_at = now()
  `)
}

async function clearCursor(db: SqlRunner): Promise<void> {
  await db.execute(sql`DELETE FROM kv_store WHERE mount = ${KV_MOUNT} AND key = ${KV_CURSOR_KEY}`)
}

export const GOVERNANCE_RECOMPUTE_BUDGET_MS = 25_000

export interface GovernanceRecomputeResult {
  batches: number
  scanned: number
  updated: number
  hasMore: boolean
  wrapped: boolean
}

export async function runGovernanceRecompute(
  db: Db,
  opts?: { budgetMs?: number; batchSize?: number },
): Promise<GovernanceRecomputeResult> {
  const budgetMs = opts?.budgetMs ?? GOVERNANCE_RECOMPUTE_BUDGET_MS
  const limit = opts?.batchSize ?? RECOMPUTE_DEFAULT_BATCH
  const deadline = Date.now() + budgetMs

  const start = await loadCursor(db)
  let afterDate = start?.date
  let afterId = start?.id
  let batches = 0
  let scanned = 0
  let updated = 0
  let hasMore = true
  let wrapped = false
  while (hasMore) {
    const r = await db.transaction(async (tx) => {
      const res = await recomputeGovernanceVerdicts(tx, { limit, afterDate, afterId })
      if (res.hasMore) await saveCursor(tx, { date: res.lastDate!, id: res.lastId! })
      else await clearCursor(tx)
      return res
    })
    batches += 1
    scanned += r.scanned
    updated += r.updated
    hasMore = r.hasMore
    if (!hasMore) {
      wrapped = true
      break
    }
    afterDate = r.lastDate
    afterId = r.lastId
    if (Date.now() >= deadline) break
  }
  return { batches, scanned, updated, hasMore, wrapped }
}
