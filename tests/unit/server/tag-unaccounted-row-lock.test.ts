import { describe, it, expect, vi } from 'vitest'
import { capturingTx } from './sql-capture'

vi.mock('../../../server/db/audit', () => ({ recordAuditEvent: vi.fn(async () => undefined) }))

const { tagUnaccountedTx } = await import('../../../server/utils/tag-unaccounted')

const TEAMMATE = '9a1e0000-0000-4000-8000-000000000001'
const DAY = '9a1e0000-0000-4000-8000-0000000000a1'

describe('tagUnaccountedTx day row lock', () => {
  it('takes the archive floor lock first, then reads the day row FOR UPDATE, the lock the bulk worklist takes next', async () => {
    const { tx, issued } = capturingTx(() => [])
    await expect(
      tagUnaccountedTx(tx, TEAMMATE, DAY, { setProject: false, projectVal: null, setActivity: true, activityVal: 'x' }),
    ).rejects.toMatchObject({ statusCode: 404 })
    expect(issued[0]!.text).toContain('FROM provider_usage_archive_state')
    expect(issued[0]!.text).toContain('FOR SHARE')
    expect(issued[1]!.text).toContain('FROM unaccounted_usage uu')
    expect(issued[1]!.text).toMatch(/FOR UPDATE OF uu/)
  })
})
