// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ToolBreakdown from '../../../app/components/usage/ToolBreakdown.vue'

const line = (median_usd: number | null) =>
  mount(ToolBreakdown, {
    props: { label: 'Copilot', detail: { tool: 'github-copilot', usd: '9.00', active_days: 5, sessions: 5, median_usd, models: [], days: [] } } as never,
    global: { stubs: { UiEyebrow: true } },
  }).get('[data-testid="tool-sessions"]').text()

describe('an opened tool: what half of the sessions cost', () => {
  it.each([
    [2.1, '5 sessions. Half cost about $2.10 or less.'],
    [0.004, '5 sessions. Half cost under $0.01.'],
    [null, '5 sessions.'],
  ])('a median of %s', (median, want) => expect(line(median)).toBe(want))
})
