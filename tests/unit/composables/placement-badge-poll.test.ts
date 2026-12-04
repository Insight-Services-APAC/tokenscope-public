// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { refreshPlacementBadge } from '../../../app/composables/useAlertCounts'

const data = ref<{ entries: Record<string, number>; placementCountedAt: string | null } | null>(null)
const refreshNuxtData = vi.fn(async () => {})

beforeEach(() => {
  vi.useFakeTimers()
  data.value = { entries: {}, placementCountedAt: '2026-11-26T10:00:00.000Z' }
  refreshNuxtData.mockReset()
  refreshNuxtData.mockImplementation(async () => {})
  vi.stubGlobal('refreshNuxtData', refreshNuxtData)
  vi.stubGlobal('useNuxtData', () => ({ data }))
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('refreshPlacementBadge', () => {
  it('asks again every 2 s until the stored count time moves, then stops', async () => {
    refreshPlacementBadge()
    await vi.advanceTimersByTimeAsync(0)
    expect(refreshNuxtData).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(2)
    data.value = { entries: { 'placement-decisions': 2 }, placementCountedAt: '2026-11-26T10:00:05.000Z' }
    await vi.advanceTimersByTimeAsync(2000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(3)
  })

  it('after a first read that starts a recount, asks again until the recount is done', async () => {
    vi.resetModules()
    const counts = ref<{ entries: Record<string, number>; placementRecounting?: boolean }>({ entries: {} })
    let recountingLeft = 3
    refreshNuxtData.mockImplementation(async () => {
      recountingLeft -= 1
      counts.value = recountingLeft > 0 ? { entries: {}, placementRecounting: true } : { entries: { 'placement-decisions': 4 } }
    })
    vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin' }) }))
    vi.stubGlobal('useLazyFetch', () => ({ data: counts, refresh: async () => {}, status: ref('success') }))
    const { useAlertCounts } = await import('../../../app/composables/useAlertCounts')
    const { countOf } = useAlertCounts()
    counts.value = { entries: {}, placementRecounting: true }
    await vi.advanceTimersByTimeAsync(4000 * 4)
    expect(refreshNuxtData).toHaveBeenCalledTimes(3)
    expect(countOf('placement-decisions')).toBe(4)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(3)
  })

  it('header and sidebar share one retry, it stops within 30 s, and a later read starts again', async () => {
    vi.resetModules()
    const counts = ref<{ entries: Record<string, number>; placementRecounting?: boolean }>({ entries: {} })
    refreshNuxtData.mockImplementation(async () => {
      counts.value = { entries: {}, placementRecounting: true }
    })
    vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin' }) }))
    vi.stubGlobal('useLazyFetch', () => ({ data: counts, refresh: async () => {}, status: ref('success') }))
    const { useAlertCounts } = await import('../../../app/composables/useAlertCounts')
    useAlertCounts()
    useAlertCounts()
    counts.value = { entries: {}, placementRecounting: true }
    await vi.advanceTimersByTimeAsync(4000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(7)
    counts.value = { entries: {}, placementRecounting: true }
    await vi.advanceTimersByTimeAsync(4000)
    expect(refreshNuxtData).toHaveBeenCalledTimes(8)
  })

  it('gives up after 30 s when the count never moves', async () => {
    refreshPlacementBadge()
    await vi.advanceTimersByTimeAsync(60_000)
    const calls = refreshNuxtData.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(15)
    expect(calls).toBeLessThanOrEqual(17)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refreshNuxtData.mock.calls.length).toBe(calls)
  })
})
