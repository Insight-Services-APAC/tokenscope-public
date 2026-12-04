import { describe, it, expect, afterEach, vi } from 'vitest'
import { baseAllowanceUsd, forgetRequestAllowance, rememberRequestAllowance } from '../../../server/utils/base-allowance'
import { applyRlsContext } from '../../../server/db/rls'
import { batchedReads } from '../../../server/db/batched-reads'

type Db = Parameters<typeof baseAllowanceUsd>[0]

const ctx = { userRegionId: 'r', userOrgPath: 'p', userRole: 'admin' as const, userTeammateId: 't' }

function fakeTx(contextRow: Record<string, unknown>, settingRows: unknown[] = []) {
  const execute = vi.fn()
  execute.mockResolvedValueOnce([contextRow]).mockResolvedValue(settingRows)
  return { tx: { execute } as unknown as Db, execute }
}

describe('baseAllowanceUsd inside a request reads the figure from the context statement', () => {
  afterEach(() => {
    delete process.env.NUXT_BASE_ALLOWANCE_USD
  })

  it('uses the saved figure the context statement returned, with no further statement', async () => {
    const { tx, execute } = fakeTx({ base_allowance_usd: '150.00' })
    await applyRlsContext(tx, ctx)
    expect(await baseAllowanceUsd(tx)).toBe(150)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('keeps the figure through the batched-reads wrapper', async () => {
    const { tx, execute } = fakeTx({ base_allowance_usd: '150.00' })
    await applyRlsContext(tx, ctx)
    expect(await baseAllowanceUsd(batchedReads(tx))).toBe(150)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('falls back to the installation setting when nothing is saved, still with no further statement', async () => {
    process.env.NUXT_BASE_ALLOWANCE_USD = '40'
    const { tx, execute } = fakeTx({ base_allowance_usd: null })
    await applyRlsContext(tx, ctx)
    expect(await baseAllowanceUsd(tx)).toBe(40)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('reads the table outside a request, and again after a save forgets the request copy', async () => {
    const execute = vi.fn().mockResolvedValue([{ value_numeric: '200', saved_at: '2026-12-04T00:00:00.000Z' }])
    const tx = { execute } as unknown as Db
    expect(await baseAllowanceUsd(tx)).toBe(200)
    rememberRequestAllowance(tx, '150')
    expect(await baseAllowanceUsd(tx)).toBe(150)
    forgetRequestAllowance(tx)
    expect(await baseAllowanceUsd(tx)).toBe(200)
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
