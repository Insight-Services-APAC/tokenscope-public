// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import UseInRepo from '../../../app/components/projects/UseInRepo.vue'
import AskAboutChange from '../../../app/components/projects/AskAboutChange.vue'
import { ref } from 'vue'
import { REPO_TAG_COMMAND, CODEX_REPO_TAG_COMMAND } from '../../../shared/projects/repo-tag-command'

const STUBS = {
  UiCodeBlock: { props: ['code'], template: '<pre :data-testid="$attrs[\'data-testid\']">{{ code }}</pre>' },
  UiButton: { props: ['disabled'], emits: ['click'], template: '<button v-bind="$attrs" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>' },
}

afterEach(() => vi.unstubAllGlobals())

function stubClients(enabledClients: string[] | null) {
  vi.stubGlobal('useFetch', () => ({ data: ref(enabledClients && { enabledClients }), error: ref(null) }))
}

describe('Use in a repo', () => {
  it('is a disclosure, closed until the reader opens it', () => {
    stubClients(null)
    const w = mount(UseInRepo, { props: { code: 'ATLAS', name: 'Atlas migration' }, global: { stubs: STUBS } })
    const box = w.get('[data-testid="use-in-repo"]')
    expect(box.element.tagName).toBe('DETAILS')
    expect(box.attributes('open')).toBeUndefined()
    expect(box.get('summary').text()).toBe('Use in a repo')
  })

  it('shows the Account command and the project to pick', () => {
    stubClients(null)
    const w = mount(UseInRepo, { props: { code: 'ATLAS', name: 'Atlas migration' }, global: { stubs: STUBS } })
    expect(w.find('[data-testid="use-in-repo-command"]').text()).toBe(REPO_TAG_COMMAND)
    expect(w.find('[data-testid="use-in-repo-code"]').text()).toBe('ATLAS')
    expect(w.text()).toContain('Atlas migration')
  })

  it('gives each enabled tool its own command, and only those', () => {
    stubClients(['claude-code', 'copilot-cli', 'codex'])
    const all = mount(UseInRepo, { props: { code: 'ATLAS', name: 'Atlas migration' }, global: { stubs: STUBS } })
    expect(all.find('[data-testid="use-in-repo-command-codex"]').text()).toBe(CODEX_REPO_TAG_COMMAND)
    expect(all.find('[data-testid="use-in-repo-copilot"]').text()).toContain('project')
    stubClients(['codex'])
    const only = mount(UseInRepo, { props: { code: 'ATLAS', name: 'Atlas migration' }, global: { stubs: STUBS } })
    expect(only.find('[data-testid="use-in-repo-command"]').exists()).toBe(false)
    expect(only.find('[data-testid="use-in-repo-copilot"]').exists()).toBe(false)
    expect(only.find('[data-testid="use-in-repo-command-codex"]').exists()).toBe(true)
  })

  it('states the conditions: membership and a restart', () => {
    stubClients(null)
    const w = mount(UseInRepo, { props: { code: 'ATLAS', name: 'Atlas migration' }, global: { stubs: STUBS } })
    expect(w.text()).toContain('members of it')
    expect(w.text()).toContain('after a restart')
    expect(w.text()).not.toContain('everyone')
  })
})

describe('Ask them about it', () => {
  const props = { code: 'ATLAS', teammateId: '9a1e0000-0000-4000-8000-000000000002', name: 'Ana', window: { month: '2026-08' } }

  it('posts the person and the window, then says it was sent', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ created: true })
    vi.stubGlobal('$fetch', fetchMock)
    const w = mount(AskAboutChange, { props, global: { stubs: STUBS } })
    await w.find('[data-testid="ask-button"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/me/projects/ATLAS/team/ask', { method: 'POST', body: { teammate_id: props.teammateId, month: '2026-08' } })
    expect(w.find('[data-testid="ask-sent"]').exists()).toBe(true)
    expect(w.find('[data-testid="ask-button"]').exists()).toBe(false)
  })

  it('says so when the person was already asked today', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockResolvedValue({ created: false }))
    const w = mount(AskAboutChange, { props, global: { stubs: STUBS } })
    await w.find('[data-testid="ask-button"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="ask-already"]').exists()).toBe(true)
  })

  it('keeps the button and shows the error when the send fails', async () => {
    vi.stubGlobal('$fetch', vi.fn().mockRejectedValue({ statusCode: 403, statusMessage: 'Forbidden', data: { detail: 'No.' } }))
    const w = mount(AskAboutChange, { props, global: { stubs: STUBS } })
    await w.find('[data-testid="ask-button"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="ask-error"]').exists()).toBe(true)
    expect(w.find('[data-testid="ask-button"]').exists()).toBe(true)
  })
})
