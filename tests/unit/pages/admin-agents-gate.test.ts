// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineComponent, h, onErrorCaptured, ref, Suspense } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import AgentsPage from '../../../app/pages/admin/agents.vue'

const STUBS = {
  AdminResultToast: true,
  AdminDataTable: true,
  AgentLinkDialog: true,
  AgentAddDialog: true,
  ConfirmActionDialog: true,
  NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
}

function stubNuxt(features: string[] | undefined, capsFails = false) {
  const listCalls: string[] = []
  vi.stubGlobal('definePageMeta', () => {})
  vi.stubGlobal('useSession', () => ({ session: ref({ role: 'platform-admin', regionId: 'r1' }) }))
  vi.stubGlobal('useFetch', async (url: string) =>
    capsFails && url === '/api/v1/me/capabilities'
      ? { data: ref(null), error: ref(new Error('capabilities 500')) }
      : { data: ref(url === '/api/v1/me/capabilities' ? (features ? { features } : {}) : null), error: ref(null) },
  )
  vi.stubGlobal('useLazyFetch', (url: string) => {
    listCalls.push(url)
    return { data: ref({ agents: [] }), error: ref(null), refresh: vi.fn(async () => {}), pending: ref(false) }
  })
  vi.stubGlobal('createError', (e: unknown) => Object.assign(new Error('createError'), e))
  vi.stubGlobal('$fetch', vi.fn(async () => ({})))
  return listCalls
}

async function mountPage() {
  const errors: unknown[] = []
  const Host = defineComponent({
    setup() {
      onErrorCaptured((e) => {
        errors.push(e)
        return false
      })
      return () => h(Suspense, null, { default: () => h(AgentsPage) })
    },
  })
  const w = mount(Host, { global: { stubs: STUBS } })
  await flushPromises()
  return { w, errors }
}

afterEach(() => vi.unstubAllGlobals())

describe('the agents admin page and the agent run cost source', () => {
  it('off: the page is not found, and it never shows the load error or the add button', async () => {
    const listCalls = stubNuxt(['m365-copilot'])
    const { w, errors } = await mountPage()
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ statusCode: 404, fatal: true })
    expect(w.find('[data-testid="admin-agents"]').exists()).toBe(false)
    expect(w.text()).not.toContain("Couldn't load agents")
    expect(w.text()).not.toContain('Add an agent by hand')
    expect(listCalls).toEqual([])
  })

  it('off with no features at all: not found', async () => {
    stubNuxt(undefined)
    const { errors } = await mountPage()
    expect(errors[0]).toMatchObject({ statusCode: 404 })
  })

  it('a capabilities call that fails is not read as off: the page loads and its list call speaks for itself', async () => {
    const listCalls = stubNuxt(undefined, true)
    const { w, errors } = await mountPage()
    expect(errors).toEqual([])
    expect(w.find('[data-testid="admin-agents"]').exists()).toBe(true)
    expect(listCalls).toEqual(['/api/v1/admin/agents'])
  })

  it('on: the page renders as before', async () => {
    const listCalls = stubNuxt(['agent-cost'])
    const { w, errors } = await mountPage()
    expect(errors).toEqual([])
    expect(w.find('[data-testid="admin-agents"]').exists()).toBe(true)
    expect(listCalls).toEqual(['/api/v1/admin/agents'])
  })
})
