// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import Onboarding from '../../../app/components/home/Onboarding.vue'

vi.mock('../../../app/components/connect/ConnectClientDialog.vue', () => ({
  default: { props: ['kind'], template: '<div data-testid="guide" :data-kind="kind ?? \'\'" />' },
}))
afterEach(() => vi.unstubAllGlobals())

function show(enabledClients: string[] | null) {
  vi.stubGlobal('useFetch', () => ({ data: ref(enabledClients && { enabledClients }), error: ref(null) }))
  return mount(Onboarding, {
    props: { usage: null },
    global: {
      stubs: {
        UiCard: { template: '<div><slot /></div>' },
        UiButton: { template: '<button><slot /></button>' },
        Icon: true,
        NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
      },
    },
  })
}
const offered = (w: ReturnType<typeof show>) => w.findAll('button').map((b) => b.attributes('data-testid'))

describe('Home: connecting the first tool', () => {
  it('offers only the tools this deployment enables, Codex included when it is one', () => {
    expect(offered(show(['claude-code', 'codex']))).toEqual(['onboarding-connect-desktop', 'onboarding-connect-claude', 'onboarding-connect-codex'])
    expect(offered(show(['copilot-cli']))).toEqual(['onboarding-connect-copilot'])
  })

  it('offers every tool while the deployment has not answered', () => {
    expect(offered(show(null))).toHaveLength(4)
  })

  it.each([['desktop', 'claude-desktop'], ['claude', 'claude-cli'], ['copilot', 'copilot-cli'], ['codex', 'codex']])('%s opens its own guide', async (button, kind) => {
    const w = show(null)
    expect(w.get('[data-testid="guide"]').attributes('data-kind')).toBe('')
    await w.get(`[data-testid="onboarding-connect-${button}"]`).trigger('click')
    expect(w.get('[data-testid="guide"]').attributes('data-kind')).toBe(kind)
  })
})
