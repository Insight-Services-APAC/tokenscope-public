// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import UsageLateLine from '../../../app/components/reporting/UsageLateLine.vue'
import { usageLateText } from '../../../app/components/reporting/usage-late-line'
import type { UsageFreshness } from '#shared/reports/types'

const late = (countedThrough: string | null, now: string, isLate = true): UsageFreshness => ({
  countedThrough,
  now,
  late: isLate,
})

describe('usageLateText', () => {
  it('today in the viewer\'s zone: the time only', () => {
    expect(usageLateText(late('2026-11-18T01:45:00.000Z', '2026-11-18T02:40:00.000Z'), 'UTC')).toBe(
      'Usage is counted up to 01:45. The next update is late.',
    )
  })

  it('not today in the viewer\'s zone: day, month and time', () => {
    expect(usageLateText(late('2026-11-17T23:45:00.000Z', '2026-11-18T00:40:00.000Z'), 'UTC')).toBe(
      'Usage is counted up to 17 Nov, 23:45. The next update is late.',
    )
  })

  it('"today" is the viewer\'s, from the server\'s now: the same instants in Brisbane are one day', () => {
    expect(
      usageLateText(late('2026-11-17T23:45:00.000Z', '2026-11-18T00:40:00.000Z'), 'Australia/Brisbane'),
    ).toBe('Usage is counted up to 09:45. The next update is late.')
  })

  it('no line when not late, with no instant to name, or with nothing at all', () => {
    expect(usageLateText(late('2026-11-18T01:45:00.000Z', '2026-11-18T01:50:00.000Z', false), 'UTC')).toBeNull()
    expect(usageLateText(late(null, '2026-11-18T01:50:00.000Z'), 'UTC')).toBeNull()
    expect(usageLateText(undefined, 'UTC')).toBeNull()
  })
})

describe('UsageLateLine', () => {
  it('renders one status line when late, and nothing otherwise', async () => {
    const shown = mount(UsageLateLine, {
      props: { freshness: late('2026-11-18T01:45:00.000Z', '2026-11-18T02:40:00.000Z') },
    })
    await nextTick()
    const p = shown.get('[data-testid="usage-late-line"]')
    expect(p.attributes('role')).toBe('status')
    expect(p.text()).toMatch(/^Usage is counted up to .+\. The next update is late\.$/)

    const hidden = mount(UsageLateLine, {
      props: { freshness: late('2026-11-18T01:45:00.000Z', '2026-11-18T01:50:00.000Z', false) },
    })
    await nextTick()
    expect(hidden.find('[data-testid="usage-late-line"]').exists()).toBe(false)
  })
})
