// why(perf): reads issued in one event-loop wave go to Postgres as one statement; results come back through JSON, so batch only helpers whose row handling reads numerics, dates and arrays the same either way.
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { currentPhaseName, nextReadLabel, recordReadTiming } from '../observability/request-timing'
import { shareRequestAllowance } from '../utils/base-allowance'

type Db = PostgresJsDatabase<Record<string, unknown>>

interface Pending {
  query: SQL
  label: string | undefined
  resolve: (rows: Record<string, unknown>[]) => void
  reject: (err: unknown) => void
}

export type WithDialect = { dialect: { sqlToQuery(query: SQL): { sql: string } } }

function isBatchableRead(db: Db, query: SQL): boolean {
  const raw = (db as unknown as WithDialect).dialect.sqlToQuery(query).sql
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
  if (!/^\s*\(?\s*(select|with)\b/i.test(text)) return false
  return !/\b(insert|update|delete|merge|truncate|for\s+(no\s+key\s+)?(update|share|key\s+share))\b/i.test(text)
}

export function batchedReads<T extends Db>(db: T): T {
  let queue: Pending[] = []
  let scheduled = false

  const flush = async () => {
    const wave = queue
    queue = []
    scheduled = false
    const timed = wave.some((p) => p.label !== undefined)
    const clock = (name: string) =>
      sql`(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ${sql.identifier(name)}`
    const cols = wave.flatMap((p, i) => {
      const read = sql`(SELECT COALESCE(jsonb_agg(to_jsonb(q)), '[]'::jsonb) FROM (${p.query}) q) AS ${sql.identifier(`r${i}`)}`
      return timed ? [read, clock(`t${i}`)] : [read]
    })
    if (timed) cols.unshift(clock('t_start'))
    try {
      const [row] = [...(await db.execute(sql`SELECT ${sql.join(cols, sql`, `)}`))] as Record<string, unknown>[]
      if (timed && row) {
        let prev = Number(row.t_start)
        wave.forEach((p, i) => {
          const at = Number(row[`t${i}`])
          if (p.label !== undefined) recordReadTiming(p.label, at - prev)
          prev = at
        })
      }
      wave.forEach((p, i) => {
        const v = row?.[`r${i}`]
        p.resolve((typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>[])
      })
    } catch (err) {
      for (const p of wave) p.reject(err)
    }
  }

  const enqueue = (q: SQL, phase: string | undefined) =>
    new Promise<Record<string, unknown>[]>((resolve, reject) => {
      queue.push({ query: q, label: nextReadLabel(phase), resolve, reject })
      if (!scheduled) {
        scheduled = true
        setImmediate(() => void flush())
      }
    })

  const execute = (query: SQLWrapper | string) => {
    if (typeof query === 'string') return db.execute(query)
    const q = query.getSQL()
    if (!isBatchableRead(db, q)) return db.execute(q)
    let started: Promise<Record<string, unknown>[]> | null = null
    const phase = currentPhaseName()
    const start = () => (started ??= enqueue(q, phase))
    return {
      then: <A = Record<string, unknown>[], B = never>(
        onFulfilled?: ((rows: Record<string, unknown>[]) => A | PromiseLike<A>) | null,
        onRejected?: ((err: unknown) => B | PromiseLike<B>) | null,
      ) => start().then(onFulfilled, onRejected),
      catch: <B = never>(onRejected?: ((err: unknown) => B | PromiseLike<B>) | null) => start().catch(onRejected),
      finally: (onFinally?: (() => void) | null) => start().finally(onFinally),
      [Symbol.toStringTag]: 'BatchedRead',
    }
  }

  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'execute') return execute
      return Reflect.get(target, prop, receiver)
    },
  })
  shareRequestAllowance(db, wrapped)
  return wrapped
}
