import { describe, it, expect, vi, beforeEach } from 'vitest'
import { sessionTagXactLock } from '../../../server/db/advisory-lock'
import { render, type Issued } from './sql-capture'

const audit = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined))
vi.mock('../../../server/db/audit', () => ({ recordAuditEvent: audit }))
vi.mock('../../../server/usage/own-choice', () => ({
  rebuildSpanWhereAssigned: vi.fn(async () => undefined),
  releaseDaysToLadder: vi.fn(async () => undefined),
  releaseSessionsToLadder: vi.fn(async () => undefined),
}))

const { sweepStaleDismissals } = await import('../../../server/utils/stale-dismissals')

const T1 = '9a1e0000-0000-4000-8000-0000000000d1'
const T2 = '9a1e0000-0000-4000-8000-0000000000d2'
const SA = (n: number) => `9a1e0000-0000-4000-8000-00000000e00${n}`

const CANDIDATES = [
  { id: SA(1), key: 'sess-a', teammate_id: T1 },
  { id: SA(2), key: 'sess-b', teammate_id: T1 },
  { id: SA(3), key: 'sess-a', teammate_id: T2 },
]

function respond(q: Issued): unknown[] {
  if (q.text.startsWith('SELECT sa.id::text AS id, sa.claude_session_id AS key')) return CANDIDATES
  if (q.text.startsWith('DELETE FROM session_assignment')) {
    return [{ id: SA(1), teammate_id: T1, key: 'sess-a', snapshot: '1', current: '9' }]
  }
  return []
}

function fakeDb() {
  const onDb: Issued[] = []
  const onTx: Issued[] = []
  const tx = {
    execute: async (q: never) => {
      const one = render(q)
      onTx.push(one)
      return respond(one)
    },
  }
  const db = {
    execute: async (q: never) => {
      onDb.push(render(q))
      return []
    },
    transaction: async (cb: (t: unknown) => Promise<unknown>) => await cb(tx),
  }
  return { db: db as never, tx, onDb, onTx }
}

beforeEach(() => audit.mockClear())

describe('sweepStaleDismissals', () => {
  it('runs every mutation and every audit row on the one transaction handle', async () => {
    const { db, tx, onDb } = fakeDb()
    const out = await sweepStaleDismissals(db)
    expect(out.sessions).toBe(1)
    expect(onDb).toEqual([])
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0]![0]).toBe(tx)
  })

  it('queues a rollup refresh for every swept person on the same transaction (issue 795)', async () => {
    const { db, onTx, onDb } = fakeDb()
    await sweepStaleDismissals(db)
    const refresh = onTx.find((q) => q.text.startsWith('INSERT INTO usage_rollup_refresh'))
    expect(refresh, 'the released rows carry the transaction start; the refresh keeps the gate closed until the worker sees them').toBeDefined()
    expect(refresh!.params).toContainEqual([T1])
    expect(onDb.some((q) => q.text.includes('usage_rollup_refresh'))).toBe(false)
  })

  it('rolls the sweep back when an audit row fails', async () => {
    const { db } = fakeDb()
    audit.mockRejectedValueOnce(new Error('audit down'))
    await expect(sweepStaleDismissals(db)).rejects.toThrow('audit down')
  })

  it('takes tag locks in sorted order, then the day rows, then session_assignment', async () => {
    const { db, onTx } = fakeDb()
    await sweepStaleDismissals(db)
    const texts = onTx.map((q) => q.text)

    const sortedLocks = [
      ['sess-a', T1],
      ['sess-a', T2],
      ['sess-b', T1],
    ].map(([k, t]) => render(sessionTagXactLock(k!, t!)))
    const lockAt = sortedLocks.map((l) => onTx.findIndex((q) => q.text === l.text && JSON.stringify(q.params) === JSON.stringify(l.params)))
    expect(lockAt.every((i) => i >= 0)).toBe(true)
    expect(lockAt).toEqual([...lockAt].sort((a, b) => a - b))

    const days = texts.findIndex((t) => t.startsWith('UPDATE unaccounted_usage'))
    const assignments = texts.findIndex((t) => t.startsWith('DELETE FROM session_assignment'))
    expect(days).toBeGreaterThan(lockAt[2]!)
    expect(assignments).toBeGreaterThan(days)
  })
})
