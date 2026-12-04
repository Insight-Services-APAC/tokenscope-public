// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import AgentAddDialog from '../../../app/components/admin/AgentAddDialog.vue'
import AgentLinkDialog from '../../../app/components/admin/AgentLinkDialog.vue'
import type { AgentListRow } from '../../../shared/agent-cost/types'
import { AgentLinkBody, ManualAgentBody } from '../../../shared/schemas/agent-cost'

const STUBS = { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }
const settle = async () => {
  await new Promise((r) => setTimeout(r, 300))
  await flushPromises()
}
const P = '9a1e0000-0000-4000-8000-0000000000d1'
const AGENT = '9a1e0000-0000-4000-8000-0000000000d2'

type Call = { url: string; method: string; body?: Record<string, unknown> }
let calls: Call[]
let fail: boolean

beforeEach(() => {
  calls = []
  fail = false
  vi.stubGlobal('$fetch', async (url: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', body: opts.body })
    if (url === '/api/v1/admin/agents/projects') return { projects: [{ id: P, code: 'AG-1', name: 'Harbour Portal', regionCode: 'emea' }] }
    if (fail) throw { statusCode: 409, data: { data: { detail: 'A later link is in the way' } } }
    return {}
  })
})
afterEach(() => vi.unstubAllGlobals())

const row = (over: Partial<AgentListRow> = {}): AgentListRow => ({
  id: AGENT, kind: 'foundry', name: 'triage', foundryResource: 'acct-one',
  firstSeen: '2026-11-03', lastSeen: '2026-11-20', costToDateUsd: 12, link: null, history: [], ...over,
})

describe('AgentAddDialog', () => {
  it('names the kind in the no-figure line and posts name, kind and project', async () => {
    const w = mount(AgentAddDialog, { props: { open: false }, global: { stubs: STUBS } })
    await w.setProps({ open: true })
    await flushPromises()
    expect(w.get('[data-testid="agent-add-note"]').text()).toBe(
      'Microsoft does not report run cost per agent for Copilot Studio agents, so it shows as no per-agent figure.',
    )
    await w.get('[data-testid="agent-add-kind"]').setValue('microsoft-365')
    expect(w.get('[data-testid="agent-add-note"]').text()).toContain('for Microsoft 365 agents')
    await w.get('[data-testid="agent-add-name"]').setValue('Researcher')
    await settle()
    await w.get(`[data-testid="agent-add-project-hit-${P}"]`).trigger('click')
    await w.get('form').trigger('submit')
    await flushPromises()
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toBe('/api/v1/admin/agents')
    expect(post.body).toEqual({ name: 'Researcher', kind: 'microsoft-365', projectId: P })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('cannot save without a project', async () => {
    const w = mount(AgentAddDialog, { props: { open: false }, global: { stubs: STUBS } })
    await w.setProps({ open: true })
    await flushPromises()
    await w.get('[data-testid="agent-add-name"]').setValue('Researcher')
    expect(w.get('[data-testid="agent-add-save"]').attributes('disabled')).toBeDefined()
  })
})

describe('AgentLinkDialog', () => {
  it('defaults an unlinked agent to its first day seen and posts the link', async () => {
    const w = mount(AgentLinkDialog, { props: { open: false, agent: row(), today: '2026-11-28' }, global: { stubs: STUBS } })
    await w.setProps({ open: true })
    await flushPromises()
    expect((w.get('[data-testid="agent-link-from"]').element as HTMLInputElement).value).toBe('2026-11-03')
    await settle()
    await w.get(`[data-testid="agent-link-project-hit-${P}"]`).trigger('click')
    await w.get('form').trigger('submit')
    await flushPromises()
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toBe(`/api/v1/admin/agents/${AGENT}/link`)
    expect(post.body).toEqual({ projectId: P, fromDay: '2026-11-03' })
  })

  it('a move defaults to today and shows the server reason when refused', async () => {
    fail = true
    const link = { projectId: P, projectCode: 'AG-1', projectName: 'Harbour Portal', fromDay: '2026-11-03' }
    const w = mount(AgentLinkDialog, { props: { open: false, agent: row({ link }), today: '2026-11-28' }, global: { stubs: STUBS } })
    await w.setProps({ open: true })
    await flushPromises()
    expect((w.get('[data-testid="agent-link-from"]').element as HTMLInputElement).value).toBe('2026-11-28')
    await settle()
    await w.get(`[data-testid="agent-link-project-hit-${P}"]`).trigger('click')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[data-testid="agent-link-error"]').text()).toBe('A later link is in the way')
    expect(w.emitted('saved')).toBeUndefined()
  })
})

describe('agent schemas', () => {
  it('accepts only real days and the two manual kinds', () => {
    expect(AgentLinkBody.safeParse({ projectId: P, fromDay: '2026-02-31' }).success).toBe(false)
    expect(AgentLinkBody.safeParse({ projectId: P, fromDay: '2026-02-28' }).success).toBe(true)
    expect(ManualAgentBody.safeParse({ name: 'x', kind: 'foundry', projectId: P }).success).toBe(false)
    expect(ManualAgentBody.safeParse({ name: 'x\u0000', kind: 'copilot-studio', projectId: P }).success).toBe(false)
  })
})
