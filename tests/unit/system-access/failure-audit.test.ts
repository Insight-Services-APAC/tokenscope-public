// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { auditFailedSystemCall, type SystemClient } from '../../../server/system-access/credential'

const audited: Array<Record<string, unknown>> = []
let auditShouldFail = false

vi.mock('../../../server/db/machine-rls', () => ({
  withMachineRls: async (_id: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({}),
}))
vi.mock('../../../server/db/audit', () => ({
  recordAuditEvent: async (_tx: unknown, input: Record<string, unknown>) => {
    if (auditShouldFail) throw new Error('audit down')
    audited.push(input)
  },
}))

const client = {
  id: '9a1e0000-0000-4000-8000-000000000001',
  name: 'Timesheet',
  creator: { teammateId: '9a1e0000-0000-4000-8000-000000000002', regionId: '9a1e0000-0000-4000-8000-000000000003', orgPath: 'a', role: 'platform-admin' },
} as unknown as SystemClient

const ctx = { payload: { path: '/api/v1/feed/project-costs', from: '2026-10-01', to: '2026-10-08', project: null }, ip: '10.0.0.1', ua: 'curl' }

beforeEach(() => {
  audited.length = 0
  auditShouldFail = false
})

describe('auditFailedSystemCall', () => {
  it('returns the result and writes nothing when the read succeeds', async () => {
    expect(await auditFailedSystemCall(client, ctx, async () => 42)).toBe(42)
    expect(audited).toHaveLength(0)
  })

  it('audits a failed read as failed, without the error text, and rethrows the original error', async () => {
    const boom = new Error('canceling statement due to statement timeout: SELECT secret FROM x')
    await expect(auditFailedSystemCall(client, ctx, async () => Promise.reject(boom))).rejects.toBe(boom)
    expect(audited).toHaveLength(1)
    expect(audited[0]!.eventType).toBe('system-client-failed')
    expect(audited[0]!.actorSystem).toBe(`system-client:${client.id}`)
    const payload = audited[0]!.payload as Record<string, unknown>
    expect(payload.outcome).toBe('failed')
    expect(payload.from).toBe('2026-10-01')
    expect(JSON.stringify(audited[0])).not.toContain('statement timeout')
  })

  it('still rethrows the read error when the failure audit itself cannot be written', async () => {
    auditShouldFail = true
    const boom = new Error('read failed')
    await expect(auditFailedSystemCall(client, ctx, async () => Promise.reject(boom))).rejects.toBe(boom)
  })
})
