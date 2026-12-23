// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ProjectTools from '../../../app/components/projects/ProjectTools.vue'
import type { OutlookToolRow } from '../../../shared/schemas/project-outlook'
import type { ProjectToolModels } from '../../../shared/usage/by-tool'

const tool = (name: string, total: string, bases: [OutlookToolRow['bases'][number]['basis'], string][]): OutlookToolRow => ({
  tool: name, label: name, total_usd: total, bases: bases.map(([basis, cost_usd]) => ({ basis, label: basis, cost_usd })),
})
const TOOLS = [
  tool('copilot-agent', '4.10', [['tagged', '4.10']]),
  tool('copilot-cli', '20.20', [['tagged', '15.10'], ['default', '5.10']]),
  tool('claude-code', '60.00', [['tagged', '60.00']]),
]
const MODELS: ProjectToolModels = {
  from: '2026-05-01',
  to: '2026-05-20',
  tools: [
    { tool: 'claude', models: [{ key: 'opus', label: 'Opus', usd: '60.00', gap_reason: null }] },
    { tool: 'github-copilot', models: [
      { key: 'terra', label: 'Terra', usd: '24.30', gap_reason: null },
      { key: 'none', label: 'No model given', usd: '0.00', at_least_usd: '0.00', gap_reason: 'x' },
    ] },
  ],
}

const get = vi.fn()
beforeEach(() => {
  get.mockReset()
  get.mockResolvedValue(MODELS)
  vi.stubGlobal('$fetch', get)
})
afterEach(() => vi.unstubAllGlobals())

const mountIt = (props: Record<string, unknown> = {}) =>
  mount(ProjectTools, { props: { tools: TOOLS, base: '/api/v1/me/projects/P', windowQuery: { month: '2026-05' }, ...props } })

describe('spend by tool on a project', () => {
  it('one row a tool, largest first, older tool names added together to the cent', () => {
    const w = mountIt()
    expect(w.findAll('[data-testid^="outlook-tool-"]').map((r) => r.attributes('data-testid'))).toEqual(['outlook-tool-claude', 'outlook-tool-github-copilot'])
    expect(w.get('[data-testid="outlook-tool-github-copilot"]').text()).toContain('$24.30')
  })

  it('reads the models once, when the first row is opened', async () => {
    const w = mountIt()
    expect(get).not.toHaveBeenCalled()
    await w.get('[data-testid="tool-toggle-claude"]').trigger('click')
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/api/v1/me/projects/P/tool-models', { query: { month: '2026-05' } })
    expect(w.get('[data-testid="tool-opened-claude"]').text()).toContain('Opus')
    await w.get('[data-testid="tool-toggle-github-copilot"]').trigger('click')
    await flushPromises()
    expect(get).toHaveBeenCalledTimes(1)
    const copilot = w.get('[data-testid="tool-opened-github-copilot"]').text()
    expect(copilot).toContain('Terra')
    expect(copilot).not.toContain('Opus')
    expect(copilot).toContain('Unknown')
    expect(w.get('[data-testid="tool-bases-github-copilot"]').text()).toMatch(/tagged by session \$19\.20 · own default project \$5\.10/)
  })

  it('a second row opened before the answer arrives waits for the same read', async () => {
    let answer: (v: ProjectToolModels) => void = () => {}
    get.mockReturnValueOnce(new Promise((r) => { answer = r }))
    const w = mountIt()
    await w.get('[data-testid="tool-toggle-claude"]').trigger('click')
    await w.get('[data-testid="tool-toggle-github-copilot"]').trigger('click')
    expect(get).toHaveBeenCalledTimes(1)
    answer(MODELS)
    await flushPromises()
    expect(w.get('[data-testid="tool-opened-github-copilot"]').text()).toContain('Terra')
  })

  it('says so when the models hold more than the amount read with the page, and only then', async () => {
    const opened = async (usd: string) => {
      const w = mountIt({ tools: [tool('claude-code', usd, [['tagged', usd]])] })
      await w.get('[data-testid="tool-toggle-claude"]').trigger('click')
      await flushPromises()
      return w.find('[data-testid="tool-models-newer"]').exists()
    }
    expect(await opened('60.00')).toBe(false)
    expect(await opened('59.40')).toBe(true)
  })

  it('new amounts read the models again only while a row is open, and a late answer for the old ones is dropped', async () => {
    const w = mountIt()
    await w.setProps({ tools: [...TOOLS] })
    expect(get).not.toHaveBeenCalled()
    let late: (v: ProjectToolModels) => void = () => {}
    get.mockReturnValueOnce(new Promise((r) => { late = r }))
    await w.get('[data-testid="tool-toggle-claude"]').trigger('click')
    get.mockResolvedValueOnce({ ...MODELS, tools: [{ tool: 'claude', models: [{ key: 'new', label: 'New model', usd: '1.00', gap_reason: null }] }] })
    await w.setProps({ tools: [...TOOLS] })
    await flushPromises()
    late(MODELS)
    await flushPromises()
    expect(w.get('[data-testid="tool-opened-claude"]').text()).toContain('New model')
    expect(w.get('[data-testid="tool-opened-claude"]').text()).not.toContain('Opus')
  })

  it('a failed read says so and can be tried again', async () => {
    get.mockRejectedValueOnce(new Error('500'))
    const w = mountIt()
    await w.get('[data-testid="tool-toggle-claude"]').trigger('click')
    await flushPromises()
    await w.get('[data-testid="tool-models-error"] button').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="tool-opened-claude"]').text()).toContain('Opus')
  })

  it('usage with no price reads Unknown, and a tool that cost nothing $0.00', () => {
    const w = mountIt({ tools: [{ ...tool('claude-code', '0.00', [['tagged', '0.00']]), lower_bound: true }, tool('copilot-cli', '0.00', [['tagged', '0.00']])] })
    expect(w.get('[data-testid="outlook-tool-claude"]').text()).toContain('Unknown')
    expect(w.get('[data-testid="outlook-tool-github-copilot"]').text()).toContain('$0.00')
  })

  it('a tool with some unpriced usage reads "at least", in its row, its label and how it got here', async () => {
    const w = mountIt({ tools: [{ ...tool('claude-code', '60.00', [['tagged', '60.00']]), lower_bound: true }, tool('copilot-cli', '5.00', [['tagged', '5.00']])] })
    const button = w.get('[data-testid="tool-toggle-claude"]')
    expect(button.text()).toContain('at least $60.00')
    expect(button.attributes('aria-label')).toContain('at least $60.00')
    expect(w.get('[data-testid="outlook-tool-github-copilot"]').text()).not.toContain('at least')
    await button.trigger('click')
    expect(w.get('[data-testid="tool-bases-claude"]').text()).toContain('at least $60.00')
  })

  it('models of another month are not shown under these amounts', async () => {
    const w = mountIt({ from: '2026-04-01' })
    await w.get('[data-testid="tool-toggle-claude"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="tool-models-other-days"]').text()).toContain('Reload the page')
    expect(w.text()).not.toContain('Opus')
  })

  it('Microsoft sessions sit in the Microsoft row, and only when there are any', async () => {
    const tools = [tool('m365-copilot', '3.00', [['tagged', '3.00']])]
    const w = mountIt({ tools, periodWord: 'May', m365Sessions: [{ day: '2026-05-04', credits: 1250, usd: null, firstAt: '2026-05-04T09:05:00Z', lastAt: '2026-05-04T09:40:00Z' }] })
    expect(w.find('[data-testid="project-m365-sessions"]').exists()).toBe(false)
    await w.get('[data-testid="tool-toggle-m365-copilot"]').trigger('click')
    expect(w.get('[data-testid="project-m365-session-0"]').text().replace(/\s+/g, ' ')).toBe('4 May · 09:05 to 09:40 UTC · 1,250 credits · dollars not priced')
    await w.setProps({ m365Sessions: [] })
    expect(w.find('[data-testid="project-m365-sessions"]').exists()).toBe(false)
  })
})
