// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { getDb } from '../../../server/db/index'
import { withStatementLimit, ADMIN_INLINE_STATEMENT_LIMIT_MS } from '../../../server/db/statement-limit'

let t: TestDb
let saved: { db?: string; app?: string }

beforeAll(async () => {
  t = await startTestDb()
  saved = { db: process.env.DATABASE_URL, app: process.env.TOKENSCOPE_APP_DATABASE_URL }
  delete process.env.TOKENSCOPE_APP_DATABASE_URL
  process.env.DATABASE_URL = t.url
}, 180_000)

afterAll(async () => {
  if (saved.db === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = saved.db
  if (saved.app !== undefined) process.env.TOKENSCOPE_APP_DATABASE_URL = saved.app
  await stopTestDb(t)
})

const limitNow = async (h: { execute: typeof t.db.execute }) =>
  [...(await h.execute<{ statement_timeout: string }>(sql`SHOW statement_timeout`))][0]!.statement_timeout

describe('request pool statement limit', () => {
  it('every connection of the request pool starts at 30 seconds', async () => {
    expect(await limitNow(getDb())).toBe('30s')
  })

  it('withStatementLimit raises it for the work, then the pool limit is back', async () => {
    await getDb().transaction(async (tx) => {
      const inside = await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, () => limitNow(tx))
      expect(inside).toBe('2min')
      expect(await limitNow(tx)).toBe('30s')
    })
  })

  it('nested, the outer limit survives the inner one', async () => {
    await getDb().transaction(async (tx) => {
      await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, async () => {
        expect(await withStatementLimit(tx, 5_000, () => limitNow(tx))).toBe('5s')
        expect(await limitNow(tx)).toBe('2min')
      })
      expect(await limitNow(tx)).toBe('30s')
    })
  })

  it('a caller that catches an error from the work and carries on has its limit back', async () => {
    await getDb().transaction(async (tx) => {
      await withStatementLimit(tx, ADMIN_INLINE_STATEMENT_LIMIT_MS, async () => {
        throw new Error('stale plan')
      }).catch(() => undefined)
      expect(await limitNow(tx)).toBe('30s')
    })
  })

  it('a statement over its limit is cancelled, and that error is the one the caller sees', async () => {
    const err = await getDb()
      .transaction(async (tx) => {
        await withStatementLimit(tx, 50, () => tx.execute(sql`SELECT pg_sleep(0.5)`))
      })
      .then(
        () => null,
        (e: unknown) => e as { code?: string; cause?: { code?: string } },
      )
    expect(err?.cause?.code ?? err?.code).toBe('57014')
  })
})
