// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import FlagsHandedOn, { type HandedOnFlag } from '../../../app/components/usage/FlagsHandedOn.vue'

const STUBS = { UiCard: { template: '<section v-bind="$attrs"><slot /></section>' }, UiEyebrow: { template: '<h2><slot /></h2>' } }

function flag(over: Partial<HandedOnFlag>): HandedOnFlag {
  return { id: 'f1', day: '2026-11-10', tool: 'claude-code', over_usd: '450.00', status: 'waiting', escalated_at: null, decided_at: null, decided_by: null, ...over }
}

describe('FlagsHandedOn', () => {
  it.each([
    [flag({}), /^Waiting for an admin$/],
    [flag({ status: 'accepted', decided_by: 'Dee Admin', decided_at: '2026-11-18T00:00:00Z' }), /^Dee Admin: "It's all correct", .+$/],
    [flag({ status: 'flagged-wrong', decided_by: 'Dee Admin', decided_at: '2026-11-18T00:00:00Z' }), /^Dee Admin: "Flag as wrong" \(one session excluded\), .+$/],
  ])('%#', (f, text) => {
    const w = mount(FlagsHandedOn, { props: { flags: [f], dayLabel: (d: string) => d }, global: { stubs: STUBS } })
    expect(w.find('[data-testid="flag-handed-on-status-f1"]').text().replace(/\s+/g, ' ')).toMatch(text)
  })

  it('nothing escalated: nothing shown', () => {
    const w = mount(FlagsHandedOn, { props: { flags: [], dayLabel: (d: string) => d }, global: { stubs: STUBS } })
    expect(w.find('[data-testid="flags-handed-on"]').exists()).toBe(false)
  })
})
