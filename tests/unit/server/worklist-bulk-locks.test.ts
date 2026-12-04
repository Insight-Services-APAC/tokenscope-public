import { describe, it, expect, vi, beforeEach } from 'vitest'
import { sessionTagXactLock } from '../../../server/db/advisory-lock'
import { capturingTx, render, type Issued } from './sql-capture'

const tagSession = vi.hoisted(() => vi.fn(async () => ({ kept_on_ended: null })))
const tagUnaccounted = vi.hoisted(() => vi.fn(async () => ({ tagged: true })))

vi.mock('../../../server/db/audit', () => ({ recordAuditEvent: vi.fn(async () => undefined) }))
vi.mock('../../../server/utils/tag-session', () => ({ tagSessionTx: tagSession }))
vi.mock('../../../server/utils/tag-unaccounted', () => ({ tagUnaccountedTx: tagUnaccounted }))
vi.mock('../../../server/m365/session-decisions', () => ({
  dismissM365Sessions: vi.fn(),
  lockM365Sessions: vi.fn(async () => new Map()),
  m365SessionsOnEnded: vi.fn(async () => []),
  restoreM365Sessions: vi.fn(),
}))
vi.mock('../../../server/m365/tag-session', () => ({ tagM365SessionTx: vi.fn() }))

const { applyWorklistBulk } = await import('../../../server/utils/worklist-bulk')

const TEAMMATE = '9a1e0000-0000-4000-8000-000000000001'
const DAY_LOW = '9a1e0000-0000-4000-8000-0000000000a1'
const DAY_HIGH = '9a1e0000-0000-4000-8000-0000000000b2'

function respond(q: Issued): unknown[] {
  if (q.text.includes('SELECT DISTINCT')) return ['s-a', 's-b', 's-c'].map((k) => ({ k }))
  if (q.text.includes('FROM unaccounted_usage')) {
    return [DAY_LOW, DAY_HIGH].map((id) => ({ id, decided: false }))
  }
  return []
}

const body = (action: 'tag' | 'dismiss') =>
  ({
    action,
    sessions: ['s-c', 's-a', 's-b'],
    unaccounted: [DAY_HIGH, DAY_LOW],
    m365_sessions: [],
    project_id: null,
  }) as never

beforeEach(() => {
  tagSession.mockClear()
  tagUnaccounted.mockClear()
})

describe('applyWorklistBulk lock order', () => {
  it.each(['tag', 'dismiss'] as const)('%s: the archive floor first, then session tag locks in sorted order, then the day rows FOR UPDATE in id order', async (action) => {
    const { tx, issued } = capturingTx(respond)
    await applyWorklistBulk(tx, TEAMMATE, body(action))

    const sortedLocks = ['s-a', 's-b', 's-c'].map((s) => render(sessionTagXactLock(s, TEAMMATE)))
    expect(issued[0]!.text).toContain('FROM provider_usage_archive_state')
    expect(issued[0]!.text).toContain('FOR SHARE')
    expect(issued.slice(1, 4)).toEqual(sortedLocks)

    const dayRead = issued.findIndex((q) => q.text.includes('FROM unaccounted_usage') && q.text.includes('FOR UPDATE'))
    expect(dayRead).toBeGreaterThan(3)
    expect(issued[dayRead]!.text).toMatch(/ORDER BY id FOR UPDATE/)
  })

  it('tag: tags the days in sorted id order', async () => {
    const { tx } = capturingTx(respond)
    await applyWorklistBulk(tx, TEAMMATE, body('tag'))
    const ids = (tagUnaccounted.mock.calls as unknown as unknown[][]).map((c) => c[2])
    expect(ids).toEqual([DAY_LOW, DAY_HIGH])
  })
})
