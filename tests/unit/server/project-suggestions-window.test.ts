import { describe, it, expect, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { splitBounds } from '../../../server/usage/rollup-gate'

const gates = vi.hoisted(() => ({ value: [null] as unknown[] }))
vi.mock('../../../server/usage/rollup-gate', async (orig) => ({
  ...(await orig<typeof import('../../../server/usage/rollup-gate')>()),
  resolveRollupCoverage: vi.fn(async () => ({})),
  resolveRollupGates: vi.fn(async () => gates.value),
}))

const { suggestProjects } = await import('../../../server/usage/project-suggestions')

const TEAMMATE = '9a1e0000-0000-4000-8000-000000000001'
const NOW = '2026-12-05T06:17:00.000Z'
const dialect = new PgDialect()

async function deviceRead(gate: unknown) {
  gates.value = [gate]
  const seen: { sql: string; params: unknown[] }[] = []
  const tx = {
    execute: vi.fn(async (q: SQL) => {
      const { sql, params } = dialect.sqlToQuery(q)
      seen.push({ sql: sql.replace(/\s+/g, ' '), params })
      return []
    }),
  }
  await suggestProjects(tx as never, TEAMMATE, NOW)
  return seen.find((s) => s.sql.includes('WITH convs AS'))!
}

describe('suggestions: settled days come from the daily session rollup', () => {
  const gate = { settledThrough: '2026-12-04', todayUtc: '2026-12-05' }

  it('reads settled days from usage_session_daily and only the live day from the ledger', async () => {
    const read = await deviceRead(gate)
    expect(read.sql).toContain('FROM usage_session_daily s')
    expect(read.params).toContain('2026-11-05')
    expect(read.params).toContain('2026-12-04')
    expect(read.params).toContain('2026-12-05T00:00:00.000Z')
    expect(read.params).not.toContain('2026-11-05T06:17:00.000Z')
  })

  it('the window splitBounds is handed starts at a UTC midnight (negative control: the old mid-day start is refused)', () => {
    expect(splitBounds(gate, { startIso: '2026-11-05T00:00:00.000Z', endIso: NOW })).not.toBeNull()
    expect(splitBounds(gate, { startIso: '2026-11-05T06:17:00.000Z', endIso: NOW })).toBeNull()
  })

  it('without a gate, reads the same thirty whole days from the ledger', async () => {
    const read = await deviceRead(null)
    expect(read.sql).not.toContain('usage_session_daily')
    expect(read.params).toContain('2026-11-05T00:00:00.000Z')
    expect(read.params).toContain(NOW)
  })

  it('counts the same days as the provider-day read', async () => {
    gates.value = [gate]
    const seen: unknown[][] = []
    const tx = { execute: vi.fn(async (q: SQL) => (seen.push(dialect.sqlToQuery(q).params), [])) }
    await suggestProjects(tx as never, TEAMMATE, NOW)
    expect(seen.every((p) => p.includes('2026-11-05'))).toBe(true)
  })
})
