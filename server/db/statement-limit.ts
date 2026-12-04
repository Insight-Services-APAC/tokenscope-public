import { sql } from 'drizzle-orm'

export const ADMIN_INLINE_STATEMENT_LIMIT_MS = 120_000

export async function withStatementLimit<T>(
  tx: { execute: (query: ReturnType<typeof sql.raw>) => PromiseLike<unknown> },
  ms: number,
  work: () => Promise<T>,
): Promise<T> {
  const before = (await tx.execute(sql`
    SELECT s.prev, set_config('statement_timeout', ${String(Math.trunc(ms))}, true)
      FROM (SELECT current_setting('statement_timeout') AS prev OFFSET 0) s`)) as Iterable<{ prev: string }>
  const prev = [...before][0]!.prev
  const restore = () => tx.execute(sql`SELECT set_config('statement_timeout', ${prev}, true)`)
  let result: T
  try {
    result = await work()
  } catch (err) {
    await Promise.resolve(restore()).catch(() => undefined)
    throw err
  }
  await restore()
  return result
}
