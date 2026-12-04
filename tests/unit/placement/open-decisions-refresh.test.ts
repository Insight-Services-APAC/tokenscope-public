import { describe, it, expect, vi, beforeEach } from 'vitest'

const calls: string[] = []
let release: (() => void) | null = null
const fail = { on: false }

vi.mock('../../../server/db', () => ({ getDb: () => ({}) }))
vi.mock('../../../server/utils/request-clock', () => ({ requestClock: (e: { today: string }) => ({ today: e.today }) }))
vi.mock('../../../server/reconciliation/org-setup-read', () => ({
  refreshOpenDecisionCount: async (_db: unknown, o: { today: string }) => {
    calls.push(o.today)
    if (fail.on) throw new Error('boom')
    if (calls.length === 1) await new Promise<void>((r) => { release = r })
    return 1
  },
}))

const { refreshOpenDecisionCountSoon, settleOpenDecisionRefresh } = await import('../../../server/reconciliation/open-decisions-refresh')
const ev = (today: string) => ({ today }) as never

beforeEach(() => { calls.length = 0; release = null; fail.on = false })

describe('refreshOpenDecisionCountSoon', () => {
  it('writes that land during a refresh share one follow-up refresh', async () => {
    refreshOpenDecisionCountSoon(ev('2026-11-26'))
    refreshOpenDecisionCountSoon(ev('2026-11-26'))
    refreshOpenDecisionCountSoon(ev('2026-11-27'))
    await vi.waitFor(() => expect(release).not.toBeNull())
    release!()
    await settleOpenDecisionRefresh()
    expect(calls).toEqual(['2026-11-26', '2026-11-27'])
  })

  it('a failed refresh is logged and never thrown at the write', async () => {
    fail.on = true
    expect(() => refreshOpenDecisionCountSoon(ev('2026-11-26'))).not.toThrow()
    await expect(settleOpenDecisionRefresh()).resolves.toBeUndefined()
    expect(calls).toEqual(['2026-11-26'])
  })
})
