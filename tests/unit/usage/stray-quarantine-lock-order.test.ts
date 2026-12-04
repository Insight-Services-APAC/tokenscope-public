import { describe, it, expect, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

import { sweepStrayQuarantines } from '../../../server/usage/over-emission-detection'

vi.mock('../../../server/db/audit', () => ({
  recordAuditEvent: vi.fn(async () => ({ id: '9a1e0000-0000-4000-8000-0000000000f1' })),
}))

const dialect = new PgDialect()
const FLAG_ID = '9a1e0000-0000-4000-8000-0000000000a1'
const TEAMMATE = '9a1e0000-0000-4000-8000-0000000000b1'

function fakeDb(flagRows: unknown[]) {
  const inTx: string[] = []
  const render = (query: SQL): string => dialect.sqlToQuery(query).sql
  const tx = {
    execute: async (query: SQL) => {
      const text = render(query)
      inTx.push(text)
      if (text.includes('FOR UPDATE OF oe')) return flagRows
      if (text.includes('UPDATE session_quarantine')) return [{ id: '9a1e0000-0000-4000-8000-0000000000c1' }]
      return []
    },
  }
  const db = {
    execute: async () => [{ id: FLAG_ID }],
    transaction: async (fn: (t: typeof tx) => Promise<number>) => fn(tx),
  }
  return { db, inTx }
}

const FLAG_ROW = {
  teammate_id: TEAMMATE,
  day: '2026-07-15',
  tool: 'claude-code',
  state: 'open',
  conversation_id: 'conv-1',
}

describe('sweepStrayQuarantines lock order', () => {
  it('locks the flag before it touches the quarantine', async () => {
    const { db, inTx } = fakeDb([FLAG_ROW])
    const res = await sweepStrayQuarantines(db as never)
    expect(res.lifted).toBe(1)
    const lockAt = inTx.findIndex((s) => s.includes('FOR UPDATE OF oe'))
    const quarantineAt = inTx.findIndex((s) => s.includes('UPDATE session_quarantine'))
    expect(lockAt).toBe(0)
    expect(quarantineAt).toBeGreaterThan(lockAt)
  })

  it('rechecks the open quarantine and the stray usage in the locking statement', async () => {
    const { db, inTx } = fakeDb([FLAG_ROW])
    await sweepStrayQuarantines(db as never)
    const lock = inTx[0]!
    expect(lock).toContain('FROM session_quarantine sq')
    expect(lock).toContain('sq.resolved_at IS NULL')
    expect(lock).toContain('FROM attribution_record ar')
  })

  it('lifts nothing and writes nothing when the recheck under the lock finds no row', async () => {
    const { db, inTx } = fakeDb([])
    const res = await sweepStrayQuarantines(db as never)
    expect(res.lifted).toBe(0)
    expect(inTx).toHaveLength(1)
  })
})
