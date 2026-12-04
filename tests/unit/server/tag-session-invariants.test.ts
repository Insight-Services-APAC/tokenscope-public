import { describe, it, expect, vi } from 'vitest'
import { sessionTagXactLock } from '../../../server/db/advisory-lock'
import { capturingTx, render, type Issued } from './sql-capture'

vi.mock('../../../server/db/audit', () => ({ recordAuditEvent: vi.fn(async () => undefined) }))
vi.mock('../../../server/usage/own-choice', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  assertMayTagTo: vi.fn(async () => undefined),
  sessionTagCells: vi.fn(async () => ({ frozen: [], movable: [{ tool: 'claude-code', day: '2026-01-02' }] })),
  rebuildSpanWhereAssigned: vi.fn(async () => undefined),
  releaseSessionsToLadder: vi.fn(async () => undefined),
}))

const { tagSessionTx } = await import('../../../server/utils/tag-session')

const TEAMMATE = '9a1e0000-0000-4000-8000-000000000001'
const PROJECT = '9a1e0000-0000-4000-8000-000000000002'
const SESSION = '9a1e0000-0000-4000-8000-000000000003'
const OPTS = { actorSystem: 'test' }

function respond(q: Issued): unknown[] {
  if (q.text.startsWith('SELECT COUNT(*)')) return [{ n: '3' }]
  if (q.text.includes('FROM project WHERE id =') && q.text.includes('cost_owning_unit_id')) {
    return [{ code: 'P1', cost_owning_unit_id: '9a1e0000-0000-4000-8000-000000000004', ended: false }]
  }
  return []
}

describe('tagSessionTx ordering and ledger writes', () => {
  it('takes the archive floor lock, then the session tag lock, before it reads anything', async () => {
    const { tx, issued } = capturingTx(() => [])
    await expect(
      tagSessionTx(tx, TEAMMATE, SESSION, { setProject: false, projectVal: null, setActivity: true, activityVal: 'x' }, OPTS),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(issued[0]!.text).toContain('FROM provider_usage_archive_state')
    expect(issued[0]!.text).toContain('FOR SHARE')
    expect(issued[1]).toEqual(render(sessionTagXactLock(SESSION, TEAMMATE)))
    expect(issued[1]!.text).toContain('pg_advisory_xact_lock')
    expect(issued[2]!.text).toContain('FROM attribution_record')
  })

  it('locks the target project row FOR UPDATE before the ledger UPDATE', async () => {
    const { tx, issued } = capturingTx(respond)
    await tagSessionTx(tx, TEAMMATE, SESSION, { setProject: true, projectVal: PROJECT, setActivity: false, activityVal: null }, OPTS)
    const read = issued.findIndex((q) => q.text.includes('FROM project WHERE id =') && q.text.includes('cost_owning_unit_id'))
    const write = issued.findIndex((q) => q.text.startsWith('UPDATE attribution_record'))
    expect(read).toBeGreaterThan(-1)
    expect(write).toBeGreaterThan(read)
    expect(issued[read]!.text).toMatch(/\bFOR UPDATE\b/)
  })

  it('stamps ts_recorded = now() on the project ledger mutation', async () => {
    const { tx, issued } = capturingTx(respond)
    await tagSessionTx(tx, TEAMMATE, SESSION, { setProject: true, projectVal: PROJECT, setActivity: false, activityVal: null }, OPTS)
    const writes = issued.filter((q) => q.text.startsWith('UPDATE attribution_record'))
    expect(writes).toHaveLength(1)
    expect(writes[0]!.text).toContain('ts_recorded = now()')
  })

  it('stamps ts_recorded = now() on the activity ledger mutation', async () => {
    const { tx, issued } = capturingTx(respond)
    await tagSessionTx(tx, TEAMMATE, SESSION, { setProject: false, projectVal: null, setActivity: true, activityVal: 'review' }, OPTS)
    const writes = issued.filter((q) => q.text.startsWith('UPDATE attribution_record'))
    expect(writes).toHaveLength(1)
    expect(writes[0]!.text).toContain('ts_recorded = now()')
  })
})
