// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import type {
  TelemetryReader,
  UsageRecord,
  SessionSummary,
  ReaderHealth,
  ParseCounters,
} from '../../../server/azure/reader'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'

function makeSessionRow(instanceId: string) {
  return {
    instance_id: instanceId,
    teammate_id: '22222222-2222-4222-8222-222222222222',
    region_id: '33333333-3333-4333-8333-333333333333',
    org_unit_id: '44444444-4444-4444-8444-444444444444',
    cost_owning_unit_id: '55555555-5555-4555-8555-555555555555',
    project_code_hash: null,
    tool: 'claude-code',
    identity_state: 'confirmed',
  }
}

function makeFakeDb(sessionRows: ReturnType<typeof makeSessionRow>[]) {
  const execute = vi.fn()
  execute.mockResolvedValueOnce(sessionRows)
  execute.mockResolvedValue([])
  const failIfInsertCalled = () => {
    throw new Error('unexpected insert — this scenario writes nothing')
  }
  const tx = { execute, insert: failIfInsertCalled }
  const transaction = vi.fn(async (cb: (tx: typeof tx) => Promise<unknown>) => cb(tx))
  return { execute, transaction, insert: failIfInsertCalled }
}

class AllRejectedReader implements TelemetryReader {
  constructor(private readonly rejectsPerSession: number) {}
  async getSessionUsage(
    _sessionId: string,
    _sinceTsEvent?: Date,
    counters?: ParseCounters,
  ): Promise<UsageRecord[]> {
    if (counters) counters.rejectedClaudeSessionId += this.rejectsPerSession
    return []
  }
  async listSessions(): Promise<SessionSummary[]> {
    return []
  }
  async healthCheck(): Promise<ReaderHealth> {
    return { ok: true, kind: 'local', latencyMs: 0 }
  }
}

describe('runReadJoiner — ParseCounters reaches JoinResult (S10)', () => {
  it('a session whose records were ALL rejected reports the reject on JoinResult.parseCounters, not just a local object the caller never sees', async () => {
    const instanceId = '11111111-1111-4111-8111-111111111111'
    const db = makeFakeDb([makeSessionRow(instanceId)])
    const reader = new AllRejectedReader(2)

    const result = await runReadJoiner(db as never, reader, {
      sessionIds: [instanceId],
      now: new Date('2026-07-01T00:00:00Z'),
    })

    expect(result.parseCounters.rejectedClaudeSessionId).toBe(2)
    expect(result.parseCounters.rejectedModel).toBe(0)
    expect(result.parseCounters.rejectedProjectCodeHash).toBe(0)
    expect(result.parseCounters.rejectedSourceRunId).toBe(0)
    expect(result.parseCounters.skippedNoTimestamp).toBe(0)
    expect(result.sessionsProcessed).toBe(1)
    expect(result.attributionRowsWritten).toBe(0)
    expect(result.errors).toBe(0)
    expect(result.telemetryOnlySpend).toEqual([])
  })

  it('accumulates rejects ADDITIVELY across multiple sessions in one tick', async () => {
    const idA = '11111111-1111-4111-8111-111111111111'
    const idB = '99999999-9999-4999-8999-999999999999'
    const db = makeFakeDb([makeSessionRow(idA), makeSessionRow(idB)])
    const reader = new AllRejectedReader(3)

    const result = await runReadJoiner(db as never, reader, {
      sessionIds: [idA, idB],
      now: new Date('2026-07-01T00:00:00Z'),
    })

    expect(result.sessionsProcessed).toBe(2)
    expect(result.parseCounters.rejectedClaudeSessionId).toBe(6)
  })
})
