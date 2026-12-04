// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import PlacementIntro from '../../../app/components/admin/PlacementIntro.vue'
import { PLACEMENT_PRECEDENCE } from '../../../shared/placement/precedence'

const fetchMock = vi.fn()
const NOW = '2026-11-25T10:00:00.000Z'

function stub(role: string) {
  vi.stubGlobal('useSession', () => ({ session: ref({ role }) }))
  vi.stubGlobal('$fetch', fetchMock)
}
beforeEach(() => fetchMock.mockReset())
afterEach(() => vi.unstubAllGlobals())

describe('PlacementIntro', () => {
  it('writes the order once as a numbered list', async () => {
    stub('admin')
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.findAll('[data-testid="placement-precedence"] li')).toHaveLength(PLACEMENT_PRECEDENCE.length)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows no warning to someone who cannot read the cycle', async () => {
    stub('admin')
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').exists()).toBe(false)
  })

  it('warns when the read is older than the window and reads again on Read now', async () => {
    stub('platform-admin')
    let stale = true
    fetchMock.mockImplementation(async (rawUrl: unknown, opts?: { method?: string }) => {
      if (typeof rawUrl !== 'string') return undefined
      const url = rawUrl
      if (url.endsWith('/freshness')) {
        return { startedAt: stale ? '2026-11-01T00:00:00.000Z' : NOW, remaining: 0, failed: 0, complete: !stale, now: NOW, stale, staleReason: stale ? 'cycle-old' : null, staleAfterHours: 48 }
      }
      if (url.endsWith('/cycle') && opts?.method === 'POST') { stale = false; return { id: 'c', startedAt: NOW } }
      if (url.endsWith('/pass')) return { checked: 0, errors: 0, remaining: 0 }
      throw new Error(`unexpected ${url}`)
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').text()).toContain('The full directory check is overdue')
    expect(w.find('[data-testid="placement-stale"]').text()).toContain('Full directory check started 1 Nov')
    await w.find('[data-testid="placement-stale-read"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls.some(([u, o]) => String(u).endsWith('/cycle') && o?.method === 'POST')).toBe(true)
    expect(w.emitted('read')).toHaveLength(1)
    expect(w.find('[data-testid="placement-stale"]').exists()).toBe(false)
  })

  it('a start that failed leaves the warning up and shows the error beside it', async () => {
    stub('platform-admin')
    fetchMock.mockImplementation(async (rawUrl: unknown, opts?: { method?: string }) => {
      if (typeof rawUrl !== 'string') return undefined
      const url = rawUrl
      if (url.endsWith('/freshness')) {
        return { startedAt: '2026-11-01T00:00:00.000Z', remaining: 0, failed: 0, complete: false, now: NOW, stale: true, staleReason: 'cycle-old', staleAfterHours: 48, topSet: true }
      }
      if (url.endsWith('/cycle') && opts?.method === 'POST') throw { statusCode: 502, data: { detail: 'Graph said no' } }
      throw new Error(`unexpected ${url}`)
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    await w.find('[data-testid="placement-stale-read"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').exists()).toBe(true)
    expect(w.find('[data-testid="placement-stale-error"]').text()).toContain('Graph said no')
  })

  it('a freshness request that fails shows the warning with the error, not silence', async () => {
    stub('platform-admin')
    vi.stubGlobal('$fetch', () => Promise.reject({ statusCode: 500, data: { detail: 'Freshness is down' } }))
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').text()).toContain('Freshness is down')
  })

  it('an unfinished recent check shows no warning of its own', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({ startedAt: '2026-11-25T09:00:00.000Z', remaining: 7, failed: 2, complete: false, now: NOW, stale: false, staleReason: null, staleAfterHours: 48, topSet: true })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').exists()).toBe(false)
  })

  it('says plainly that the check does not run while no top is set', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({ startedAt: '2026-11-25T09:00:00.000Z', lastRunAt: null, remaining: 0, failed: 0, complete: true, now: NOW, stale: false, staleReason: null, staleAfterHours: 48, topSet: false })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-no-top"]').text()).toContain('does not run until the top of the organisation is set')
    expect(w.find('[data-testid="placement-clocks"]').exists()).toBe(false)
  })

  it('when only the last-run rule trips, the button continues the current cycle and never starts a new one', async () => {
    stub('platform-admin')
    fetchMock.mockImplementation(async (rawUrl: unknown, opts?: { method?: string }) => {
      if (typeof rawUrl !== 'string') return undefined
      const url = rawUrl
      if (url.endsWith('/freshness')) {
        return { startedAt: '2026-11-20T00:00:00.000Z', lastRunAt: '2026-11-22T08:00:00.000Z', readCadence: 'month', remaining: 3, failed: 0, complete: false, now: NOW, stale: true, staleReason: 'worker-quiet', staleAfterHours: 792, topSet: true }
      }
      if (url.endsWith('/pass')) return { checked: 3, errors: 0, remaining: 0 }
      if (url.endsWith('/cycle') && opts?.method === 'POST') throw new Error('must not start a new cycle')
      throw new Error(`unexpected ${url}`)
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale-read"]').text()).toBe('Run the check now')
    await w.find('[data-testid="placement-stale-read"]').trigger('click')
    await flushPromises()
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/cycle'))).toBe(false)
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/pass'))).toBe(true)
  })

  it('names the roster read separately from the placement check', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({ startedAt: '2026-11-01T00:00:00.000Z', rosterReadAt: '2026-11-11T06:55:00.000Z', remaining: 0, failed: 0, complete: true, now: NOW, stale: true, staleReason: 'cycle-old', staleAfterHours: 48 })
    const w = mount(PlacementIntro)
    await flushPromises()
    const text = w.find('[data-testid="placement-stale"]').text()
    expect(text).toContain('Full directory check started 1 Nov.')
    expect(text).toContain('The check has never run.')
    expect(text).toContain('The company directory itself was last read')
    expect(w.find('[data-testid="placement-clocks"]').text()).toMatch(/\. The company directory itself/)
  })

  it('names the last run and the cadence, so an old cycle start is not read as a stuck check', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({
      startedAt: '2026-09-01T00:00:00.000Z', lastRunAt: '2026-11-25T09:00:00.000Z', readCadence: 'month',
      remaining: 0, failed: 0, complete: true, now: NOW, stale: true, staleReason: 'cycle-old', staleAfterHours: 792,
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    const text = w.find('[data-testid="placement-stale"]').text()
    expect(text).toContain('a monthly check should have started in the last 33 days')
    expect(text).toContain('Full directory check started 1 Sep (monthly). Last run 1h ago.')
  })

  it('says the check itself has gone quiet when the cycle is recent but the worker has not run for 2 days', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({
      startedAt: '2026-11-20T00:00:00.000Z', lastRunAt: '2026-11-22T08:00:00.000Z', readCadence: 'month',
      remaining: 0, failed: 0, complete: true, now: NOW, stale: true, staleReason: 'worker-quiet', staleAfterHours: 792,
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    const text = w.find('[data-testid="placement-stale"]').text()
    expect(text).toContain('has not run for more than 2 days')
    expect(text).toContain('Last run 3d ago.')
    expect(text).not.toContain('is overdue')
  })

  it('shows the two clocks as plain information, with no warning, when nothing is stale', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({
      startedAt: '2026-11-01T00:00:00.000Z', lastRunAt: '2026-11-25T09:20:00.000Z', readCadence: 'month',
      remaining: 0, failed: 0, complete: true, now: NOW, stale: false, staleReason: null, staleAfterHours: 792,
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').exists()).toBe(false)
    expect(w.find('[data-testid="placement-clocks"]').text()).toBe('Full directory check started 1 Nov (monthly). Last run 40m ago.')
  })

  it('adds the current check\'s unread count to the clock line only when it is above zero', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({
      startedAt: '2026-11-01T00:00:00.000Z', lastRunAt: '2026-11-25T09:20:00.000Z', readCadence: 'month',
      remaining: 0, failed: 30, complete: true, now: NOW, stale: false, staleReason: null, staleAfterHours: 792,
    })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-clocks"]').text()).toBe(
      'Full directory check started 1 Nov (monthly). Last run 40m ago. 30 people could not be read in this check.',
    )
    expect(w.text()).not.toContain('Last placement check started')
  })

  it('reads again when the page that holds it calls refresh, so a cleared failure stops showing', async () => {
    stub('platform-admin')
    const fresh = (failed: number) => ({
      startedAt: '2026-11-01T00:00:00.000Z', lastRunAt: '2026-11-25T09:20:00.000Z', readCadence: 'month',
      remaining: 0, failed, complete: true, now: NOW, stale: false, staleReason: null, staleAfterHours: 792,
    })
    fetchMock.mockResolvedValue(fresh(30))
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-clocks"]').text()).toContain('30 people could not be read')
    fetchMock.mockResolvedValue(fresh(0))
    await (w.vm as unknown as { refresh: () => Promise<void> }).refresh()
    await flushPromises()
    expect(w.find('[data-testid="placement-clocks"]').text()).toBe('Full directory check started 1 Nov (monthly). Last run 40m ago.')
  })

  it('says so when no read has ever run', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({ startedAt: null, remaining: 0, failed: 0, complete: false, now: NOW, stale: true, staleAfterHours: 48 })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').text()).toContain('No placement check has run yet')
  })

  it('ignores a page that answers with something else', async () => {
    stub('platform-admin')
    fetchMock.mockResolvedValue({ rows: [] })
    const w = mount(PlacementIntro)
    await flushPromises()
    expect(w.find('[data-testid="placement-stale"]').exists()).toBe(false)
  })
})
