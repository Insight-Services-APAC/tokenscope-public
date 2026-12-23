// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runUsageRollup } from '../../../server/workers/usage-rollup'

const mocks = vi.hoisted(() => ({ billed: vi.fn(), alerts: vi.fn() }))
vi.mock('../../../server/billed/billed-unit-writer', () => ({ runBilledUnitRollup: mocks.billed }))
vi.mock('../../../server/ai-budget/alert-facts', () => ({ evaluateBudgetAlerts: mocks.alerts }))

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(() => {
  mocks.billed.mockReset()
  mocks.alerts.mockReset()
})

const done = { placementMoves: 0, microsoftMarked: 0, coverageDaysRecorded: 0, rebuilt: [], remaining: false }

describe('budget alerts run only on a complete billed rebuild', () => {
  it('a failed billed rebuild skips alert evaluation and does not fail the rollup', async () => {
    mocks.billed.mockRejectedValue(Object.assign(new Error('boom'), { code: '40P01' }))
    const res = await runUsageRollup(t.db as never)
    expect(res.billedMonthsRemaining).toBe(true)
    expect(res).toMatchObject({ partsFailed: 1, firstPartFailure: 'Business Unit totals of the bills: code 40P01' })
    expect(mocks.alerts).not.toHaveBeenCalled()
  })

  it('months still queued skip alert evaluation', async () => {
    mocks.billed.mockResolvedValue({ ...done, remaining: true })
    await runUsageRollup(t.db as never)
    expect(mocks.alerts).not.toHaveBeenCalled()
  })

  it('a finished rebuild evaluates alerts once', async () => {
    mocks.billed.mockResolvedValue(done)
    expect((await runUsageRollup(t.db as never)).partsFailed).toBe(0)
    expect(mocks.alerts).toHaveBeenCalledTimes(1)
  })
})
