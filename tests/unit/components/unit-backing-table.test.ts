// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import UnitBacking from '../../../app/components/ai-budget/UnitBacking.vue'

const unit = {
  unitId: 'u1',
  name: 'Unit A',
  regionCode: 'r1',
  totalUsd: 26614,
  unbackedUsd: 26614,
  buckets: { covered: 0, above: 0, 'no-budget': 0, 'no-project': 114, 'not-broken-down': 26500 },
  fix: { kind: 'not-broken-down', usd: 26500, line: '$26,500 reported by the provider for 3 people who have not signed in, with no project yet.', buttonLabel: null, projectIds: [], projects: [] },
  canAct: true,
  assignHref: '/x',
}
const data = { month: '2026-11', throughDay: '2026-11-19', sentence: 'S.', scopeName: 'the company', totalUsd: 26614, unbackedUsd: 26614, units: [unit], total: 1, offset: 0, limit: 25, nextOffset: null }

describe('who stands behind the spend: the table', () => {
  it('is a table whose column headers name each value, and the spend and the gap are separate cells', async () => {
    vi.stubGlobal('$fetch', () => Promise.resolve(data))
    const w = mount(UnitBacking, { global: { stubs: { UiButton: true, NuxtLink: true } } })
    await flushPromises()
    expect(w.find('[role="table"]').exists()).toBe(true)
    expect(w.findAll('[role="columnheader"]').map((h) => h.text())).toEqual(['Business Unit', 'Spend this month', 'No budget behind it', 'The largest fix'])
    const row = w.find('[data-testid="unit-backing-row"]')
    expect(row.attributes('role')).toBe('row')
    expect(row.findAll('[role="cell"]').length).toBeGreaterThanOrEqual(4)
    expect(row.find('[data-testid="unit-backing-spend"]').text()).toContain('$26,614')
    expect(row.find('[data-testid="unit-backing-nobudget"]').text()).toContain('$26,614')
    expect(row.find('[data-testid="unit-backing-fix"]').text()).toContain('$26,500 reported by the provider')
    expect(row.findAll('[aria-hidden="true"]').length).toBe(2)
    vi.unstubAllGlobals()
  })
})

describe('who stands behind the spend: projects with no budget', () => {
  const askUnit = (projects: { id: string; code: string; name: string; managers: string[] }[]) => ({
    ...unit,
    fix: { kind: 'ask', usd: 900, line: '2 projects of this unit run with no budget: $900.', buttonLabel: 'Ask their managers', projectIds: projects.map((p) => p.id), projects },
  })
  const P1 = { id: '9a1e0000-0000-4000-8000-0000000000a1', code: 'atlas', name: 'Atlas', managers: ['Mia Manager'] }
  const P2 = { id: '9a1e0000-0000-4000-8000-0000000000a2', code: 'borealis', name: 'Borealis', managers: [] }

  async function mountWith(u: ReturnType<typeof askUnit>, post = vi.fn(() => Promise.resolve({ asked: 1, alreadyAsked: 0, noManager: false }))) {
    vi.stubGlobal('$fetch', (url: string, opts?: { method?: string; body?: unknown }) => (opts?.method === 'POST' ? post(url, opts) : Promise.resolve({ ...data, units: [u] })))
    const w = mount(UnitBacking, { global: { stubs: { UiButton: { template: '<button><slot /></button>' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
    await flushPromises()
    return { w, post }
  }

  it('names a project with its manager and sends to that manager only', async () => {
    const { w, post } = await mountWith(askUnit([P1, P2]))
    const lines = w.findAll('[data-testid="unit-backing-project"]')
    expect(lines).toHaveLength(2)
    expect(lines[0]!.text()).toContain('Atlas')
    expect(lines[0]!.text()).toContain('Managed by Mia Manager')
    await lines[0]!.find('button').trigger('click')
    await flushPromises()
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0]).toEqual([`/api/v1/ai-budget/unit-opening/u1/ask-manager`, expect.objectContaining({ body: { projectId: P1.id } })])
    vi.unstubAllGlobals()
  })

  it('says "No manager set" with the place to set one, and offers no send', async () => {
    const { w } = await mountWith(askUnit([P1, P2]))
    const none = w.findAll('[data-testid="unit-backing-project"]')[1]!
    expect(none.find('[data-testid="unit-backing-no-manager"]').text()).toContain('No manager set.')
    expect(none.find('a[href="/projects/borealis"]').exists()).toBe(true)
    expect(none.find('button').exists()).toBe(false)
    vi.unstubAllGlobals()
  })

  it('lists nothing when the server named no project (the viewer cannot open them)', async () => {
    const { w } = await mountWith(askUnit([]))
    expect(w.find('[data-testid="unit-backing-projects"]').exists()).toBe(false)
    expect(w.find('[data-testid="unit-backing-fix"] button').exists()).toBe(false)
    vi.unstubAllGlobals()
  })
})
