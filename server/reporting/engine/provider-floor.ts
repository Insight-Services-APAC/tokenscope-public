import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export async function readProviderArchiveFloor(tx: Tx): Promise<string | null> {
  const [row] = [
    ...(await tx.execute<{ floor: string | null }>(sql`
      SELECT archived_through::text AS floor FROM provider_usage_archive_state WHERE id = 'singleton'`)),
  ]
  return row?.floor ?? null
}

export async function withStableFloor<T>(tx: Tx, run: (floor: string | null) => Promise<T>): Promise<T> {
  let floor = await readProviderArchiveFloor(tx)
  let result = await run(floor)
  for (let i = 0; i < 2; i++) {
    const after = await readProviderArchiveFloor(tx)
    if (after === floor) return result
    floor = after
    result = await run(floor)
  }
  return result
}
