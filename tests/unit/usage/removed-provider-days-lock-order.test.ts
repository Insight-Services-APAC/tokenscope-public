import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { announceRemovedProviderDays } from '../../../server/usage/removed-provider-days'

const dialect = new PgDialect()

const TEAMMATE_B = '9a1e0000-0000-4000-8000-0000000000b2'
const TEAMMATE_A = '9a1e0000-0000-4000-8000-0000000000a1'

function captureDb() {
  const statements: { text: string; params: unknown[] }[] = []
  const db = {
    execute: async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query)
      statements.push({ text, params })
      return []
    },
  }
  return { db, statements }
}

describe('announceRemovedProviderDays lock order', () => {
  it('requests rebuilds in tool order whatever order the removals arrive in', async () => {
    const { db, statements } = captureDb()
    await announceRemovedProviderDays(db as never, [
      { teammateId: TEAMMATE_B, date: '2026-07-02', tool: 'zeta-tool' },
      { teammateId: TEAMMATE_A, date: '2026-07-01', tool: 'alpha-tool' },
      { teammateId: TEAMMATE_B, date: '2026-07-03', tool: 'mid-tool' },
    ])
    const rebuildKeys = statements
      .filter((s) => s.text.includes('INSERT INTO usage_rollup_rebuild'))
      .map((s) => s.params.find((p) => typeof p === 'string' && p.startsWith('provider-days-removed:')))
    expect(rebuildKeys).toEqual([
      'provider-days-removed:alpha-tool',
      'provider-days-removed:mid-tool',
      'provider-days-removed:zeta-tool',
    ])
  })

  it('inserts the per-person recompute requests in person id order', async () => {
    const { db, statements } = captureDb()
    await announceRemovedProviderDays(db as never, [
      { teammateId: TEAMMATE_B, date: '2026-07-02', tool: 'claude-code' },
      { teammateId: TEAMMATE_A, date: '2026-07-01', tool: 'claude-code' },
    ])
    const insert = statements.find((s) => s.text.includes('INSERT INTO unaccounted_recompute_request'))
    expect(insert).toBeDefined()
    expect(insert!.text).toMatch(/FROM removed\s+ORDER BY teammate_id\s+ON CONFLICT/)
  })
})
