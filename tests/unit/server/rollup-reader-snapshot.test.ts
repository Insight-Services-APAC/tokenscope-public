// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

const TEAMMATE = '9a1e0000-0000-4000-8000-0000000000d1'
const SUBJECT = '9a1e0000-0000-4000-8000-0000000000d2'
const NOW = Date.parse('2026-12-05T06:17:00.000Z')

vi.mock('../../../server/auth/rbac', () => ({
  requireAuth: vi.fn(async () => ({ teammateId: TEAMMATE })),
}))
vi.mock('../../../server/utils/request-clock', () => ({ requestClock: () => ({ now: NOW }) }))
vi.mock('../../../server/utils/validated-body', () => ({ getValidated: vi.fn(async () => ({})) }))
vi.mock('h3', async (orig) => ({
  ...(await orig<typeof import('h3')>()),
  getRouterParam: () => SUBJECT,
  getValidatedQuery: async (_e: unknown, parse: (d: unknown) => unknown) => parse({ src: 'all' }),
  setHeader: () => undefined,
}))

const txs: Array<{ id: number }> = []
const calls: Array<{ opts: unknown }> = []
const withRequestRls = vi.fn(async (_event: unknown, fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
  const tx = { id: txs.length }
  txs.push(tx)
  calls.push({ opts })
  return fn(tx)
})
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: (...args: unknown[]) => withRequestRls(...(args as [unknown, (tx: unknown) => Promise<unknown>, unknown])),
}))

const resolveRollupGate = vi.fn(async (..._args: unknown[]) => null)
vi.mock('../../../server/usage/rollup-gate', () => ({
  resolveRollupGate: (...args: unknown[]) => resolveRollupGate(...args),
  resolveRollupCoverage: vi.fn(async () => ({})),
  resolveRollupGates: vi.fn(async () => []),
  resolveClosedWindowGates: vi.fn(async () => []),
}))

vi.mock('../../../server/db/preview-features', () => ({ previewSwitches: vi.fn(async () => ({ 'ai-budget': false })) }))

vi.mock('../../../server/auth/report-scope', () => ({ resolveReportGrants: vi.fn(async () => ({ teammate: 'all' })) }))
vi.mock('../../../server/db/batched-reads', () => ({ batchedReads: (tx: unknown) => tx }))
vi.mock('../../../server/reporting/report-cache', () => ({
  withReportCache: async (_e: unknown, _k: unknown, fn: () => Promise<unknown>) => fn(),
  identityKey: () => 'k',
  normalizedQuery: () => 'q',
}))
const fetchTokenSheet = vi.fn(async (..._a: unknown[]) => [])
vi.mock('../../../server/reporting/teammate', () => ({
  resolveDrillScope: vi.fn(async () => ({ usage: {}, token: 'all', label: 'All' })),
  fetchTeammateIdentity: vi.fn(async () => ({ id: SUBJECT, isActive: true, displayName: 'X', practice: null, region: null, costOwningUnit: null })),
  subjectHasInScopeRow: vi.fn(async () => true),
  fetchTeammateTokenSheet: (...a: unknown[]) => fetchTokenSheet(...a),
  fetchTeammateContribution: vi.fn(async () => ({
    headlineUsd: 0,
    activeDays: 0,
    surfaceMix: [],
    provenanceMix: [],
    worklist: { untaggedUsd: 0, untaggedDays: 0, activityTaggedUsd: 0, untaggableUsd: 0 },
  })),
  teammateDrillKey: () => 'd',
  writeDrillAudit: vi.fn(async () => undefined),
}))
vi.mock('../../../server/reporting/teammate-freshness', () => ({
  subjectFreshness: vi.fn(async () => ({ stale: null, thresholdHours: 1 })),
}))
vi.mock('../../../shared/auth/report-visibility', () => ({ teammateDrillAdmission: () => ({ admit: true }) }))
vi.mock('../../../server/reports/settling', () => ({ providerStatesForWindow: () => [] }))
vi.mock('../../../server/reports/coverage-meta', () => ({ reportCoverageMeta: vi.fn(async () => ({})) }))

beforeEach(() => {
  txs.length = 0
  calls.length = 0
  withRequestRls.mockClear()
  resolveRollupGate.mockClear()
  fetchTokenSheet.mockClear()
})

describe('GET /me/ai-budget', () => {
  it('reads coverage, gate and spend in one repeatable-read snapshot', async () => {
    const handler = (await import('../../../server/api/v1/me/ai-budget.get')).default
    await expect(handler({ context: {} } as never)).rejects.toMatchObject({ statusCode: 404 })
    expect(withRequestRls).toHaveBeenCalledTimes(1)
    expect(calls[0]!.opts).toEqual({ isolationLevel: 'repeatable read' })
  })
})

describe('GET /reports/teammate/:id', () => {
  it('resolves the gate the data is read against inside the data transaction, at repeatable read', async () => {
    const handler = (await import('../../../server/api/v1/reports/teammate/[id]/index.get')).default
    await handler({ context: {} } as never)
    expect(withRequestRls).toHaveBeenCalledTimes(2)
    expect(calls[1]!.opts).toEqual({ isolationLevel: 'repeatable read' })
    const dataTx = txs[1]
    expect(resolveRollupGate.mock.calls.some((c) => c[0] === dataTx)).toBe(true)
    expect(fetchTokenSheet.mock.calls[0]![0]).toBe(dataTx)
  })
})
