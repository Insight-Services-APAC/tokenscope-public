// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import AllowanceAsk from '../../../app/components/usage/AllowanceAsk.vue'
import type { AllowanceAsk as Ask, AllowanceStep } from '../../../shared/usage/allowance-ask'

afterEach(() => vi.unstubAllGlobals())

function mountAsk(steps: AllowanceStep[], asked = true, items = 1, atLeast = false) {
  const read = (data: unknown) => () => ({ data: ref(data), error: ref(null), status: ref('success'), refresh: vi.fn() })
  vi.stubGlobal('useFetch', (url: string) =>
    read(url === '/api/v1/me/projects' ? { projects: [] } : { sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } })())
  vi.stubGlobal('useLazyFetch', read(null))
  const ask: Ask = { month: '2026-07', allowance_usd: '50.00', total_usd: '150.00', open_usd: '112.85', asked, tools: [], steps }
  return mount(AllowanceAsk, {
    props: { ask, atLeast, summary: { untagged_cost_usd: items ? '112.85' : '0.00', needs_tagging_count: items, needs_tagging_sessions: items, needs_tagging_days: 0 } },
    global: {
      stubs: {
        UiCard: { template: '<section><slot /></section>' },
        NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
        CopilotDefaultProjectOffer: true,
        RepoGroupOffer: true,
        Worklist: { template: '<div data-testid="worklist-stub" />' },
      },
    },
  })
}

const order = (w: ReturnType<typeof mountAsk>) => w.findAll('[data-testid^="ask-step-"]').map((s) => s.attributes('data-testid')!.slice('ask-step-'.length))

describe('AllowanceAsk', () => {
  it.each<AllowanceStep[][]>([
    [['copilot-default', 'default-project', 'ask-assignment', 'bind-repo', 'ask-to-be-added', 'tag-items']],
    [['copilot-default', 'bind-repo', 'ask-to-be-added', 'tag-items']],
    [['tag-items', 'default-project']],
  ])('shows the steps the server sends, in its order: %j', (steps) => {
    expect(order(mountAsk(steps))).toEqual(steps)
  })

  it('names the part that still needs a project, not all that is on none, and nothing is shown when not asked', () => {
    expect(mountAsk(['tag-items']).text()).toContain('$112.85 still needs a project, over your $50.00 allowance.')
    expect(mountAsk([], false).find('[data-testid="allowance-ask"]').exists()).toBe(false)
  })

  it('says "At least" when some of the usage on no project has no price', () => {
    expect(mountAsk(['tag-items'], true, 1, true).get('h2').text()).toBe('At least $112.85 still needs a project, over your $50.00 allowance.')
  })

  it.each<[AllowanceStep[], string]>([
    [['default-project'], 'Nothing is blocked. This goes once a default project is set.'],
    [['default-project', 'tag-items'], 'Nothing is blocked. This goes once a default project is set or every item is answered.'],
    [['bind-repo', 'tag-items'], 'Nothing is blocked. This goes once every item is answered.'],
    [['ask-assignment', 'ask-to-be-added'], 'Nothing is blocked.'],
  ])('closes with what would end the ask: %j', (steps, line) => {
    expect(mountAsk(steps).findAll('p').at(-1)!.text()).toBe(line)
  })

  it('never says "every item" when there is no list of items to answer', () => {
    expect(mountAsk(['bind-repo', 'tag-items'], true, 0).text()).not.toContain('every item')
    expect(mountAsk(['default-project', 'tag-items'], true, 0).findAll('p').at(-1)!.text()).toBe('Nothing is blocked. This goes once a default project is set.')
  })

  it('links the default-project step to the block that sets it', () => {
    expect(mountAsk(['default-project']).get('[data-testid="ask-step-default-project"] a').attributes('href')).toBe('/usage#default-project')
  })

  it('does not start with "Or" or "Then" when nothing comes before', () => {
    expect(mountAsk(['ask-assignment']).get('[data-testid="ask-step-ask-assignment"]').text()).toBe("Ask a project's manager to assign your usage.")
    expect(mountAsk(['default-project', 'ask-assignment']).get('[data-testid="ask-step-ask-assignment"]').text()).toBe("Or ask a project's manager to assign your usage.")
    expect(mountAsk(['tag-items']).get('[data-testid="ask-step-tag-items"] p').text()).toMatch(/^Accept suggestions/)
    expect(mountAsk(['default-project', 'tag-items']).get('[data-testid="ask-step-tag-items"] p').text()).toMatch(/^Then: accept/)
  })

  it('has no tagging control without the tag-items step', () => {
    const w = mountAsk(['default-project', 'ask-to-be-added'])
    expect(w.find('[data-testid="ask-choose"]').exists()).toBe(false)
    expect(w.find('a[href*="worklist"]').exists()).toBe(false)
  })

  it('asking for an assignment is a line, never a button', () => {
    const step = mountAsk(['ask-assignment']).get('[data-testid="ask-step-ask-assignment"]')
    expect(step.find('button').exists()).toBe(false)
    expect(step.find('a').exists()).toBe(false)
  })

  it('opens the list only when asked to', async () => {
    const w = mountAsk(['tag-items'])
    const button = w.get('[data-testid="ask-choose"]')
    expect(button.attributes('aria-expanded')).toBe('false')
    expect(w.find('[data-testid="worklist-stub"]').exists()).toBe(false)
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(w.find('[data-testid="worklist-stub"]').exists()).toBe(true)
  })
})
