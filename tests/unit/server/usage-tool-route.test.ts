// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { routeEvent } from '../../integration/helpers/route-event'
import type { Session } from '../../../server/utils/auth'

const ME = '9a1e0000-0000-4000-8000-0000000000a1'
const OTHER = '9a1e0000-0000-4000-8000-0000000000a2'
const readFor: unknown[] = []

vi.mock('../../../server/db/request-rls', () => ({ withRequestRls: (_e: unknown, fn: (tx: unknown) => unknown) => fn({}) }))
vi.mock('../../../server/db/batched-reads', () => ({ batchedReads: (tx: unknown) => tx }))
vi.mock('../../../server/db/sort-memory', () => ({ raiseSortMemory: async () => {} }))
vi.mock('../../../server/usage/rollup-gate', () => ({ resolveRollupGate: async () => null }))
vi.mock('../../../server/usage/me-live-copy', () => ({ withLiveCopy: async (_tx: unknown, who: string, gates: unknown[]) => { readFor.push(who); return gates } }))
vi.mock('../../../server/usage/me-usage-spend', () => ({
  meToolSpend: async (_tx: unknown, who: string, tool: string) => {
    readFor.push(who)
    return { tool, usd: '1.00', active_days: 1, sessions: 1, median_usd: 1, models: [], days: [] }
  },
}))
vi.mock('../../../server/usage/me-usage-window', () => ({
  teammateClaudeWindow: async (_tx: unknown, who: string) => { readFor.push(who); return { activeDays: 1, webSearches: 0, webSearchesNote: null, surfaces: [] } },
}))
vi.mock('../../../server/usage/context-residency', () => ({ contextWindowResidency: async (_tx: unknown, who: string) => { readFor.push(who); return { segments: [] } } }))
vi.mock('../../../server/usage/copilot-engagement', () => ({ copilotEngagement: async (_tx: unknown, who: string) => { readFor.push(who); return null } }))

const { default: handler } = await import('../../../server/api/v1/me/usage/tool.get')

const session = { teammateId: ME, email: 'ava@example.com', displayName: 'Ava', role: 'developer', issuedAt: '2026-12-01T00:00:00.000Z' } as unknown as Session
const call = (query: Record<string, string>, who: Session | undefined = session) => handler(routeEvent({ method: 'GET', session: who, query }))

beforeEach(() => {
  readFor.length = 0
})

describe('GET /me/usage/tool', () => {
  it('refuses a caller who is not signed in, before any read', async () => {
    await expect(handler(routeEvent({ method: 'GET', query: { tool: 'claude' } }))).rejects.toMatchObject({ statusCode: 401 })
    expect(readFor).toEqual([])
  })

  it('refuses a tool it does not know, or none', async () => {
    await expect(call({ tool: 'claude-code' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(call({})).rejects.toMatchObject({ statusCode: 400 })
    expect(readFor).toEqual([])
  })

  it.each(['claude', 'github-copilot', 'codex'])('%s: every read is for the signed-in person, whoever the request names', async (tool) => {
    await call({ tool, teammateId: OTHER, teammate_id: OTHER }).catch((e: { statusCode?: number }) => expect(e.statusCode).toBe(400))
    await call({ tool })
    expect(readFor.length).toBeGreaterThan(0)
    expect(new Set(readFor)).toEqual(new Set([ME]))
  })

  it("carries only the opened tool's own provider detail", async () => {
    expect(Object.keys(await call({ tool: 'codex' }))).not.toEqual(expect.arrayContaining(['claude']))
    expect(await call({ tool: 'claude' })).toHaveProperty('context_residency')
    expect(await call({ tool: 'github-copilot' })).toHaveProperty('copilot', null)
  })
})
