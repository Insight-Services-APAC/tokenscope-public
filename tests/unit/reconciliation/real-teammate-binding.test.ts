// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { resolveTeammateId as githubResolve } from '../../../server/reconciliation/adapters/github-identity'
import { resolveTeammateId as anthropicResolve } from '../../../server/workers/analytics-poller'

const REAL_ID = '9a1e0000-0000-4000-8000-000000000001'

function shadowAwareDb(): { db: never; seen: string[] } {
  const dialect = new PgDialect()
  const seen: string[] = []
  const db = {
    execute: async (q: SQL) => {
      const text = dialect.sqlToQuery(q).sql
      seen.push(text)
      return /NOT\s+provisional/i.test(text) ? [{ id: REAL_ID }] : [{ id: 'provisional-shadow' }]
    },
  } as never
  return { db, seen }
}

describe('identity binding feeds chargeback: the real teammate, never a provisional shadow sharing the email', () => {
  it('the GitHub identity sync binds the real teammate', async () => {
    const { db } = shadowAwareDb()
    expect(await githubResolve(db, 'dev@example.com', undefined)).toBe(REAL_ID)
  })

  it('the GitHub identity sync binds the real teammate through the Graph canonical email too', async () => {
    const { db, seen } = shadowAwareDb()
    const emptyUnlessReal = {
      execute: async (q: SQL) => {
        const rows = await (db as { execute: (q: SQL) => Promise<unknown[]> }).execute(q)
        return seen.length === 1 ? [] : rows
      },
    } as never
    expect(await githubResolve(emptyUnlessReal, 'sso@example.com', async () => 'canon@example.com')).toBe(REAL_ID)
    expect(seen).toHaveLength(2)
    for (const text of seen) expect(text).toMatch(/NOT\s+provisional/i)
  })

  it('the Anthropic poller binds the real teammate', async () => {
    const { db } = shadowAwareDb()
    expect(await anthropicResolve(db, new Map(), 'Dev@example.com')).toBe(REAL_ID)
  })
})
