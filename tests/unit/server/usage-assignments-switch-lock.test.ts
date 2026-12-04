import { describe, it, expect, vi } from 'vitest'
import { render, type Issued } from './sql-capture'

vi.mock('../../../server/alerts', () => ({
  clearUnseen: vi.fn(async () => 0),
  notify: vi.fn(),
  reportCondition: vi.fn(),
  startRun: vi.fn(async () => new Date()),
}))
vi.mock('../../../server/db/preview-features', () => ({
  assertPreviewStillOn: vi.fn(async () => undefined),
  previewRunToken: vi.fn(async () => ({ on: true })),
  PreviewSwitchedOffError: class extends Error {},
}))
vi.mock('../../../server/assignments/authority', () => ({
  assignmentRecipients: vi.fn(async () => ({ assignerActive: true, ids: ['9a1e0000-0000-4000-8000-000000000009'] })),
}))

const { runUsageAssignments } = await import('../../../server/workers/usage-assignments')

const ASSIGNMENT = '9a1e0000-0000-4000-8000-0000000000c1'
const ENDING_ROW = {
  id: ASSIGNMENT,
  created_by: '9a1e0000-0000-4000-8000-0000000000c2',
  from_day: '2026-01-01',
  to_day: '2026-02-01',
  ends_on: '2026-02-01',
  ending_project: null,
  projects: ['P'],
}

function respond(q: Issued, inTx: boolean): unknown[] {
  if (q.text.startsWith('SELECT replaces_id::text')) return [{ replaces_id: null }]
  if (q.text.includes('AS due')) return [{ due: false }]
  if (q.text.includes('status = \'waiting\'')) return [{ id: ASSIGNMENT }]
  if (q.text.includes('CROSS JOIN LATERAL')) return inTx ? [ENDING_ROW] : [{ id: ASSIGNMENT }]
  return []
}

describe('usage-assignments worker takes the switch lock first', () => {
  it('opens every transaction with usage_switch_lock() before any assignment row is touched', async () => {
    const transactions: Issued[][] = []
    const outside: Issued[] = []
    const db = {
      execute: async (q: never) => {
        const one = render(q)
        outside.push(one)
        return respond(one, false)
      },
      transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
        const mine: Issued[] = []
        transactions.push(mine)
        return await cb({
          execute: async (q: never) => {
            const one = render(q)
            mine.push(one)
            return respond(one, true)
          },
        })
      },
    }
    const result = await runUsageAssignments(db as never, { now: new Date('2026-01-31T00:00:00Z') })
    expect(result.skipped).toBeUndefined()
    expect(transactions).toHaveLength(3)
    for (const stmts of transactions) {
      expect(stmts[0]?.text).toBe('SELECT usage_switch_lock()')
    }
    const lapseTx = transactions.find((stmts) => stmts.some((s) => s.text.includes('AS due')))!
    const rowLock = lapseTx.findIndex((s) => /FROM usage_assignment\s+WHERE id = \$\d+::uuid FOR UPDATE/.test(s.text))
    expect(rowLock).toBeGreaterThan(0)
    expect(outside.every((q) => !q.text.includes('usage_switch_lock'))).toBe(true)
  })
})
