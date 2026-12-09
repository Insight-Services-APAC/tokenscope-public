import { sql } from 'drizzle-orm'

export const REQUEST_SORT_MEMORY = '16MB'

// why(perf): a busy person's or project's window sorts tens of thousands of rows, which spill to disk at Postgres's 4 MB default and then run as fast as the disk; raised for this transaction only, never lowered
export async function raiseSortMemory(tx: {
  execute: (query: ReturnType<typeof sql.raw>) => PromiseLike<unknown>
}): Promise<void> {
  await tx.execute(
    sql`SELECT set_config('work_mem', ${REQUEST_SORT_MEMORY}, true) WHERE pg_size_bytes(current_setting('work_mem')) < pg_size_bytes(${REQUEST_SORT_MEMORY})`,
  )
}
