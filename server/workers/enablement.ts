import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export interface WorkerEnablement {
  workerName: string
  enabled: boolean
  reason: string | null
  updatedBy: string | null
  updatedAt: string | null
}

export async function isWorkerEnabled(db: AnyDb, workerName: string): Promise<boolean> {
  try {
    const rows = await db.execute<{ enabled: boolean }>(sql`
      SELECT enabled FROM worker_enablement WHERE worker_name = ${workerName} LIMIT 1
    `)
    const row = [...rows][0]
    return row ? row.enabled === true : true
  } catch {
    return true
  }
}

export async function listWorkerEnablement(db: AnyDb): Promise<WorkerEnablement[]> {
  const rows = await db.execute<{
    worker_name: string
    enabled: boolean
    reason: string | null
    updated_by: string | null
    updated_at: string | null
  }>(sql`
    SELECT worker_name, enabled, reason, updated_by::text AS updated_by, updated_at::text AS updated_at
      FROM worker_enablement
     ORDER BY worker_name
  `)
  return [...rows].map((r) => ({
    workerName: r.worker_name,
    enabled: r.enabled,
    reason: r.reason,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  }))
}

export async function setWorkerEnabled(
  db: AnyDb,
  opts: { workerName: string; enabled: boolean; reason?: string | null; updatedBy: string },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO worker_enablement (worker_name, enabled, reason, updated_by, updated_at)
    VALUES (
      ${opts.workerName},
      ${opts.enabled},
      ${opts.enabled ? null : (opts.reason ?? null)},
      ${opts.updatedBy}::uuid,
      now()
    )
    ON CONFLICT (worker_name) DO UPDATE SET
      enabled    = EXCLUDED.enabled,
      reason     = EXCLUDED.reason,
      updated_by = EXCLUDED.updated_by,
      updated_at = EXCLUDED.updated_at
  `)
}
