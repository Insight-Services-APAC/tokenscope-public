import type postgres from 'postgres'

type Sql = ReturnType<typeof postgres>

const DIRECTIVE = /^--\s*migrate:\s*concurrent-index-per-partition\s+([a-z_][a-z0-9_]*)\s*$/
const STATEMENT =
  /^CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+("?)([a-z_{}][a-z0-9_{}]*)\2\s+ON\s+\{partition\}\s/i

export interface ConcurrentPerPartition {
  table: string
  unique: boolean
  indexTemplate: string
  tail: string
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export function parseConcurrentPerPartition(file: string, body: string): ConcurrentPerPartition | null {
  const [first = '', ...rest] = body.split('\n')
  const directive = DIRECTIVE.exec(first.trim())
  if (!directive) return null
  const statement = rest
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .trim()
    .replace(/;\s*$/, '')
  const shape = STATEMENT.exec(statement)
  const tail = shape ? statement.slice(shape[0].length) : ''
  const name = shape?.[3] ?? ''
  if (
    !shape ||
    statement.includes(';') ||
    tail.includes('{partition}') ||
    !name.includes('{partition}') ||
    name !== name.toLowerCase()
  ) {
    throw new Error(
      `${file}: expected one CREATE INDEX CONCURRENTLY IF NOT EXISTS <name with {partition}> ON {partition} statement`,
    )
  }
  return { table: directive[1]!, unique: Boolean(shape[1]), indexTemplate: shape[3]!, tail }
}

export interface ApplyOptions {
  lockTimeout: string
  restoreLockTimeout: string
  step?: (run: () => Promise<void>) => Promise<void>
  log?: (line: string) => void
}

export async function applyConcurrentPerPartition(
  sql: Sql,
  file: string,
  m: ConcurrentPerPartition,
  opts: ApplyOptions,
): Promise<number> {
  const log = opts.log ?? ((l: string) => console.warn(l))
  const step = opts.step ?? ((run) => run())
  const partitions = await sql<{ name: string }[]>`
    SELECT c.relname AS name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = ${m.table}::regclass AND c.relkind = 'r'
     ORDER BY c.relname`
  if (!partitions.length) throw new Error(`${file}: ${m.table} has no partitions`)

  let done = 0
  let failed = false
  await sql.unsafe(`SET lock_timeout = '${opts.lockTimeout}'`)
  try {
    for (const { name } of partitions) {
      const indexName = m.indexTemplate.replaceAll('{partition}', name)
      if (indexName.length > 63) throw new Error(`${file}: index name ${indexName} is over 63 characters`)
      const create = `CREATE ${m.unique ? 'UNIQUE ' : ''}INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(indexName)} ON ${quoteIdent(name)} ${m.tail}`
      let skipped = false
      await step(async () => {
        const [still] = await sql<{ attached: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
             WHERE i.inhparent = ${m.table}::regclass AND c.relname = ${name}) AS attached`
        if (!still?.attached) {
          skipped = true
          return
        }
        const [stale] = await sql<{ invalid: boolean }[]>`
          SELECT NOT x.indisvalid AS invalid
            FROM pg_index x
            JOIN pg_class ic ON ic.oid = x.indexrelid
            JOIN pg_class t ON t.oid = x.indrelid
           WHERE t.relname = ${name} AND ic.relname = ${indexName}`
        if (stale?.invalid) {
          log(`${file}: ${indexName} was left invalid by an earlier attempt; building it again`)
          await sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(indexName)}`)
        }
        const started = Date.now()
        await sql.unsafe(create)
        log(`${file}: ${indexName} ready in ${Date.now() - started} ms`)
      })
      if (skipped) log(`${file}: ${name} is no longer a partition of ${m.table}; skipped`)
      else done += 1
    }
  } catch (err) {
    failed = true
    throw err
  } finally {
    const restore = sql.unsafe(`SET lock_timeout = '${opts.restoreLockTimeout}'`)
    if (failed) await restore.catch(() => undefined)
    else await restore
  }
  log(`${file}: built on ${done} partitions of ${m.table}`)
  return done
}
