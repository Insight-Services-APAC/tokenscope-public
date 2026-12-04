import { createDbClient } from './connect'

const DEADLINE_MS = 15_000

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) {
    console.warn('[stat-statements] no DATABASE_URL; skipping')
    return
  }

  const sql = createDbClient(url, { max: 1 })
  try {
    await sql`SELECT set_config('lock_timeout', '5s', false)`
    await sql`SELECT set_config('statement_timeout', ${String(DEADLINE_MS)}, false)`
    await sql`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`

    const [row] = [
      ...(await sql<{ installed: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS installed`),
    ]
    console.warn(
      row?.installed
        ? '[stat-statements] extension present'
        : '[stat-statements] extension still absent after CREATE (unexpected but non-fatal)',
    )
  } catch (err) {
    const code = (err as { code?: string })?.code ?? 'unknown'
    const message = err instanceof Error ? err.message : String(err)
    console.warn(
      `[stat-statements] not created (SQLSTATE ${code}): ${message} — ` +
        'the db-performance probe will report preloaded/installed separately; the next boot retries',
    )
  } finally {
    await sql.end({ timeout: 5 })
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.warn('[stat-statements] unexpected failure (non-fatal):', err)
    process.exit(0)
  })
