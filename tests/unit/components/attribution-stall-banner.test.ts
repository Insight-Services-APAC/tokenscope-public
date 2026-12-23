// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import AttributionStallBanner from '../../../app/components/ui/AttributionStallBanner.vue'
import { fmtInstant } from '../../../app/composables/useFormat'

const SINCE = '2026-08-19T09:41:00.000Z'

describe('UiAttributionStallBanner', () => {
  it('renders the design\'s message shape around the local-rendered instant', async () => {
    const w = mount(AttributionStallBanner, { props: { stall: { since: SINCE } } })
    await nextTick()
    const banner = w.find('[data-testid="attribution-stall-banner"]')
    expect(banner.exists()).toBe(true)
    expect(banner.text()).toMatch(
      /^Attribution has not landed data since .+\. Recent spend may be missing from these figures\.$/,
    )
    expect(banner.text()).toContain(fmtInstant(SINCE, Intl.DateTimeFormat().resolvedOptions().timeZone))
    expect(banner.attributes('role')).toBe('status')
  })

  it('a check that failed says so, and names no instant', () => {
    const w = mount(AttributionStallBanner, { props: { stall: { readFailed: true } } })
    expect(w.get('[data-testid="attribution-stall-banner"]').text()).toBe(
      "Couldn't check whether all your usage has arrived. Recent spend may be missing from these figures.",
    )
  })

  it('renders NOTHING on null — the banner auto-clears with the signal', () => {
    const w = mount(AttributionStallBanner, { props: { stall: null } })
    expect(w.find('[data-testid="attribution-stall-banner"]').exists()).toBe(false)
  })

  it('renders NOTHING when the prop is absent (a payload without the leg)', () => {
    const w = mount(AttributionStallBanner)
    expect(w.find('[data-testid="attribution-stall-banner"]').exists()).toBe(false)
  })
})
